// Move apps from one workspace of this machine to another. The settings, sessions, open questions,
// unread messages and started work of an app move; its older history stays. Every refusal comes
// before the first write. Two workspaces cannot change at once, so a private plan file holds what
// moves: the event that ends the items in the store they leave commits it, and each later step does
// nothing when it is already done, so a rerun finishes them.
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { sessionWakeFiles } from "../adapters/shared/wakeFile.ts";
import { parseAddress } from "../core/address.ts";
import { command } from "../core/cli/command.ts";
import { appInstructionsPath, crewInstructionsPath } from "../core/configuration/instructions.ts";
import {
  CONFIG_FILE_NAME,
  type Layout,
  loadLayout,
  STATE_DIR_NAME,
  validateConfig,
  type WorkspaceConfig,
} from "../core/configuration/layout.ts";
import { repositoryTop } from "../core/configuration/workspaceLink.ts";
import { fsyncDirectory, writeJsonDurable } from "../core/files/durable.ts";
import type { LockHandle } from "../core/files/lock.ts";
import { type GitRunner, systemGit } from "../core/git.ts";
import { ValidationError } from "../core/validate.ts";
import type { Registry, SessionRecord } from "../registry/schema.ts";
import {
  appKey,
  readRegistry,
  retireRegistry,
  updateRegistry,
  writtenRegistry,
} from "../registry/store.ts";
import {
  registry as currentRegistry,
  type StoreServiceContext,
  withStore,
} from "../store/context.ts";
import type { Store } from "../store/db.ts";
import {
  arrivalRoots,
  arriveApps,
  departApps,
  hasMove,
  moveFile,
  movePending,
  type MovePlan,
  openMovedItems,
  pendingMove,
  refusePendingMove,
  takenItem,
} from "../store/moves.ts";
import { reachable, sessionStates } from "../store/sessions/running.ts";
import { type Actor, ReasonedStoreError, reasonLine, StoreError } from "../store/types.ts";
import { withoutApps, withUnchangedConfig, writeConfig } from "./configEdit.ts";
import { workspaceFolders } from "./project/instructions.ts";
import { applyInstructions, instructionsPlan } from "./project/scaffold.ts";
import { authorize } from "./rename.ts";

type Raw = Record<string, unknown>;

/** One of the two workspaces, under its registry lock. */
interface Side {
  readonly layout: Layout;
  readonly lock: LockHandle;
  readonly raw: Raw;
  /** The real path of the root. */
  readonly root: string;
  readonly store: Store;
}

export interface MoveOutput {
  readonly schema: 1;
  readonly from: string;
  readonly to: string;
  readonly apps: readonly { readonly app: string; readonly path: string }[];
  readonly sessions: readonly string[];
  readonly messages: readonly string[];
  readonly questions: readonly string[];
  /** The started work items, as `APP:WORK_ID`. */
  readonly work: readonly string[];
  /** The instruction files copied to the other workspace. */
  readonly copied: readonly string[];
  /** The AGENTS.md of each moved checkout. */
  readonly instructions: readonly { readonly action: string; readonly path: string }[];
  /** The moved apps whose checkout cannot be read, so that its AGENTS.md is unchanged. */
  readonly unavailable: readonly string[];
  /** The command that reads the messages that stay. */
  readonly history: string;
  /** The configurations the move changed. */
  readonly config: readonly string[];
  /** The configuration removed because every app moved, else null. */
  readonly removedConfig: string | null;
  readonly next: readonly string[];
  readonly resumed: boolean;
}

/** `path` in `root`, resolved to its real path when it exists. */
function realPath(root: string, path: string): string {
  const absolute = resolve(root, path);
  return existsSync(absolute) ? realpathSync(absolute) : absolute;
}

/** Run `body` under both registry locks, taken in path order so that opposite moves cannot deadlock. */
function withBothLocked<T>(
  source: Omit<Side, "lock" | "raw">,
  target: Omit<Side, "lock" | "raw">,
  body: (source: Side, target: Side) => T,
): T {
  const [first, second] = source.root < target.root ? [source, target] : [target, source];
  const [firstBytes, secondBytes] = [first, second].map(({ layout }) =>
    readFileSync(layout.configFile),
  );
  return withUnchangedConfig(first.layout, firstBytes!, (firstRaw, firstLock) =>
    withUnchangedConfig(second.layout, secondBytes!, (secondRaw, secondLock) => {
      const one = { ...first, lock: firstLock, raw: firstRaw };
      const two = { ...second, lock: secondLock, raw: secondRaw };
      return first === source ? body(one, two) : body(two, one);
    }),
  );
}

const blocked = (reason: string) => new ReasonedStoreError("move-blocked", reasonLine(reason));

/** Refuse an app that something of its workspace, which keeps other apps, depends on. */
function checkSeparable(git: GitRunner, { layout, root }: Side, apps: readonly string[]): void {
  const { config } = layout;
  const staying = Object.keys(config.apps).filter((app) => !apps.includes(app));
  if (staying.length === 0) {
    return;
  }
  const notified = config.launch.delivery.notify.find((address) =>
    apps.includes(parseAddress(address).app),
  );
  if (notified !== undefined) {
    throw blocked(`launch.delivery.notify in ${layout.configFile} names ${notified}`);
  }
  for (const { apps: sharing, folder } of workspaceFolders(git, layout).folders) {
    const app = sharing.find((id) => apps.includes(id));
    const other = sharing.find((id) => staying.includes(id));
    if (app !== undefined && (folder === root || other !== undefined)) {
      const by = folder === root ? "its workspace" : other;
      throw blocked(`${app} shares the checkout ${folder} with ${by}, which stays`);
    }
  }
}

/**
 * The apps' configuration entries with paths from the new root. Instructions inside a moved checkout
 * stay there; other ones, such as those in this root's `docs/crews`, are copied.
 */
function movedEntries(source: Side, target: Side, apps: readonly string[]) {
  const { config } = source.layout;
  const places = apps.map((app) => realPath(source.root, config.apps[app]!.path));
  const copies: { from: string; to: string }[] = [];
  const entries = apps.map((app, index): [string, Raw] => {
    const raw = (source.raw.apps as Record<string, Raw>)[app]!;
    const entry: Raw = { ...raw, path: relative(target.root, places[index]!) || "." };
    const paths = (root: string, configured: Pick<WorkspaceConfig, "apps" | "instructionsRoot">) =>
      [
        appInstructionsPath(root, configured, app),
        ...config.apps[app]!.crews.map((crew) => crewInstructionsPath(root, configured, crew)),
      ].filter((path) => path !== null);
    const files = paths(source.root, config);
    const folder = dirname(files[0]!);
    if (places.some((place) => folder === place || folder.startsWith(`${place}/`))) {
      if (raw.instructionsRoot !== undefined || files.some((path) => existsSync(path))) {
        entry.instructionsRoot = relative(target.root, folder);
      }
      return [app, entry];
    }
    delete entry.instructionsRoot;
    const { instructionsRoot } = target.layout.config;
    const destinations = paths(target.root, {
      apps: {},
      ...(instructionsRoot === undefined ? {} : { instructionsRoot }),
    });
    for (const [at, path] of files.entries()) {
      const to = destinations[at]!;
      if (!existsSync(path)) {
        continue;
      }
      if (existsSync(to) && !readFileSync(to).equals(readFileSync(path))) {
        throw new ReasonedStoreError(
          "instructions-conflict",
          reasonLine(`${to} differs from ${path}: set instructionsRoot of ${app} first`),
        );
      }
      copies.push({ from: path, to });
    }
    return [app, entry];
  });
  return { copies, entries: Object.fromEntries(entries) };
}

const withEntries = (raw: Raw, entries: MovePlan["entries"]): Raw => ({
  ...raw,
  apps: { ...(raw.apps as Raw), ...entries },
});

/** Refuse an app ID, short name or session that the target has. */
function checkNames(target: Side, { entries, sessions }: Pick<MovePlan, "entries" | "sessions">) {
  const app = Object.keys(entries).find((id) => Object.hasOwn(target.layout.config.apps, id));
  if (app !== undefined) {
    throw new ReasonedStoreError("name-taken", app);
  }
  try {
    validateConfig(withEntries(target.raw, entries), target.layout.configFile);
  } catch (error) {
    throw error instanceof ValidationError
      ? new ReasonedStoreError("name-taken", reasonLine(error.issues.join("; ")))
      : error;
  }
  for (const { conversation, harness, name } of readRegistry(target.layout).sessions) {
    if (
      sessions.some(
        (session) =>
          session.name === name ||
          (session.harness === harness && session.conversation === conversation),
      )
    ) {
      throw new ReasonedStoreError("session-name-taken", name);
    }
  }
}

/** A new move of `apps`, refused when the target cannot take them. */
function planMove(
  git: GitRunner,
  source: Side,
  target: Side,
  apps: readonly string[],
  sessions: readonly SessionRecord[],
): MovePlan {
  checkSeparable(git, source, apps);
  const move = { apps, from: source.root, id: randomUUID() as string };
  const moved = { ...movedEntries(source, target, apps), sessions };
  checkNames(target, moved);
  const items = openMovedItems(source.store, target.store, move, sessions);
  const taken = takenItem(target.store, items);
  if (taken !== undefined) {
    throw new ReasonedStoreError("item-taken", taken);
  }
  return { ...move, ...items, ...moved, followUp: false, to: target.root };
}

/** Keep the history of a workspace without apps readable: `moved` is a root with the same state. */
function archiveConfig({ configFile, registryFile, root, varDir }: Layout): void {
  const archive = archiveRoot(varDir);
  mkdirSync(archive, { mode: 0o700, recursive: true });
  const state = join(archive, STATE_DIR_NAME);
  if (!existsSync(state)) {
    symlinkSync("..", state);
  }
  rmSync(registryFile, { force: true });
  renameSync(configFile, join(archive, CONFIG_FILE_NAME));
  fsyncDirectory(root);
}

const archiveRoot = (varDir: string) => join(varDir, "moved");

/** Add the moved sessions that the target lacks. */
function addSessions(
  context: StoreServiceContext,
  { layout, lock }: Side,
  config: WorkspaceConfig,
  sessions: readonly SessionRecord[],
): void {
  const joined = { ...layout, config };
  const known = readRegistry(joined).sessions;
  const missing = sessions.filter(
    (session) =>
      !known.some(
        ({ conversation, crew, harness, name }) =>
          name === session.name ||
          (harness === session.harness &&
            (conversation === session.conversation || crew === session.crew)),
      ),
  );
  if (missing.length > 0) {
    const add = (draft: { sessions: unknown[] }) => {
      draft.sessions.push(...structuredClone(missing));
    };
    updateRegistry(context.clock, joined, null, add, { held: lock });
  }
}

/** Remove the apps from the workspace they leave: wake files, sessions, then the configuration. */
function removeApps(
  context: StoreServiceContext,
  { layout, lock, raw }: Side,
  apps: readonly string[],
  sessions: readonly SessionRecord[],
  wrote: (step: string) => void,
): boolean {
  for (const { name } of sessions) {
    for (const path of sessionWakeFiles(layout, name)) {
      rmSync(path, { force: true });
    }
  }
  for (const app of apps) {
    retireRegistry(context.clock, layout, undefined, app, { held: lock });
  }
  wrote("source registry");
  const next = withoutApps(raw, apps);
  const empty = Object.keys(next.apps as object).length === 0;
  if (empty) {
    archiveConfig(layout);
  } else if (!isDeepStrictEqual(next, raw)) {
    writeConfig(layout, next);
  }
  wrote("source configuration");
  return empty;
}

interface MoveInput {
  readonly actor: Actor;
  readonly apps: readonly string[];
  readonly pending: MovePlan | undefined;
  readonly registry: Registry | undefined;
  readonly sessions: readonly SessionRecord[];
}

/** Every write of a move, under both registry locks. `wrote` is called after each. */
function applyMove(
  context: StoreServiceContext,
  sides: { readonly source: Side; readonly target: Side },
  { actor, apps, pending, registry, sessions }: MoveInput,
  wrote: (step: string) => void,
): MoveOutput {
  const { source } = sides;
  if (writtenRegistry(source.layout)?.revision !== registry?.revision) {
    throw new StoreError("registry-conflict");
  }
  const git = systemGit(context.env);
  const plan = pending ?? planMove(git, source, sides.target, apps, sessions);
  const raw = withEntries(sides.target.raw, plan.entries);
  const config = validateConfig(raw, sides.target.layout.configFile);
  const { folders, unavailable } = workspaceFolders(git, { config, root: plan.to }, plan.from);
  const sections = folders
    .filter(({ apps: ids }) => ids.some((id) => apps.includes(id)))
    .map(({ folder, scope }) => instructionsPlan(git, context.entry, folder, scope));

  const record = (move: MovePlan) => {
    departApps(source.store, actor, move);
    wrote("source journal");
    arriveApps(sides.target.store, actor, move);
    wrote("target journal");
  };
  const start = (move: MovePlan) => {
    writeJsonDurable(moveFile(source.layout), move);
    wrote("plan");
    record(move);
  };
  const plans = [plan];
  if (pending === undefined) {
    start(plan);
  } else {
    // A follow-up that the store does not have yet is planned again below.
    if (!plan.followUp || hasMove(source.store, plan)) {
      record(plan);
    }
    // What the crews got here since the interruption.
    const move = { ...plan, followUp: true, id: randomUUID() as string };
    const items = openMovedItems(source.store, sides.target.store, move, sessions);
    if (items.events.length > 0) {
      const followUp = { ...move, ...items };
      start(followUp);
      plans.push(followUp);
    }
  }

  for (const { from, to } of plan.copies) {
    if (!existsSync(to)) {
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(from, to);
    }
  }
  wrote("instruction files");
  if (!isDeepStrictEqual(raw, sides.target.raw)) {
    writeConfig(sides.target.layout, raw);
  }
  wrote("target configuration");
  const joining = [
    ...plan.sessions,
    ...sessions.filter(({ name }) => !plan.sessions.some((session) => session.name === name)),
  ];
  addSessions(context, sides.target, config, joining);
  wrote("target registry");
  for (const section of sections) {
    applyInstructions(git, section);
  }
  wrote("AGENTS.md");
  const empty = removeApps(context, source, apps, joining, wrote);
  rmSync(moveFile(source.layout), { force: true });

  const { configFile, varDir } = source.layout;
  const history = empty ? archiveRoot(varDir) : source.root;
  const ids = (list: "messages" | "questions" | "work") => [
    ...new Set(plans.flatMap((each) => each[list])),
  ];
  return {
    apps: apps.map((app) => ({ app, path: resolve(plan.to, config.apps[app]!.path) })),
    config: [sides.target.layout.configFile, ...(empty ? [] : [configFile])],
    copied: plan.copies.map(({ to }) => to),
    from: plan.from,
    history: command(context.entry, history, "msg history"),
    instructions: sections.map(({ instructions: { action, path } }) => ({ action, path })),
    messages: ids("messages"),
    next: [command(context.entry, plan.to, `crew start ${apps.join(" ")}`)],
    questions: ids("questions"),
    removedConfig: empty ? configFile : null,
    resumed: pending !== undefined,
    schema: 1,
    sessions: joining.map(({ name }) => name),
    to: plan.to,
    unavailable: unavailable.map(({ app }) => app).filter((app) => apps.includes(app)),
    work: ids("work"),
  };
}

/** The apps to move: those named, or all; an interrupted move finishes only as it began. */
function movedApps(
  config: WorkspaceConfig,
  pending: MovePlan | undefined,
  names: readonly string[],
  to: string,
): readonly string[] {
  const apps = names.length === 0 ? Object.keys(config.apps) : [...new Set(names)];
  if (pending !== undefined) {
    if (pending.to !== to || !isDeepStrictEqual([...pending.apps].sort(), [...apps].sort())) {
      throw movePending(pending);
    }
    return pending.apps;
  }
  const unknown = apps.find((app) => !Object.hasOwn(config.apps, app));
  if (unknown !== undefined) {
    throw new ReasonedStoreError("app-unknown", unknown);
  }
  return apps;
}

/**
 * The interrupted move into the workspace of `context` that brings an app of one of `checkouts`. Its
 * checkouts may already name this workspace, whose store names the ones that apps came from.
 */
export async function interruptedMove(
  context: StoreServiceContext,
  checkouts: readonly string[],
): Promise<{ readonly apps: readonly string[]; readonly source: Layout } | undefined> {
  const roots = await withStore(context, (store) => arrivalRoots(store), { existingOnly: true });
  for (const root of roots.filter((path) => existsSync(join(path, CONFIG_FILE_NAME)))) {
    const source = loadLayout(root);
    // eslint-disable-next-line no-await-in-loop -- the first match ends the search
    const plan = await withStore(
      { ...context, layout: source },
      (store) => pendingMove(source, store),
      { existingOnly: true },
    );
    const apps = plan === undefined ? [] : appsAt(plan.to, plan.entries, checkouts);
    if (plan?.to === realpathSync(context.layout.root) && apps.length > 0) {
      return { apps, source };
    }
  }
  return undefined;
}

/** The IDs of the `apps` of the workspace at `root` that are in one of `checkouts`, real paths. */
export function appsAt(
  root: string,
  apps: Readonly<Record<string, { readonly path?: unknown }>>,
  checkouts: readonly string[],
): string[] {
  return Object.keys(apps).filter((app) => {
    const top = repositoryTop(realPath(root, apps[app]!.path as string));
    return top !== null && checkouts.includes(top);
  });
}

/**
 * Only the operator or a session of each moved app may move it. The caller runs the move from the
 * other workspace, so a session that this one does not know is refused like any other.
 */
function mover(
  context: StoreServiceContext,
  registry: Registry | undefined,
  apps: readonly string[],
) {
  try {
    return apps.map((app) => authorize(context, registry, app, [app]))[0]!;
  } catch (error) {
    if (error instanceof StoreError && error.code === "caller-unbound") {
      throw new ReasonedStoreError(
        "caller-unauthorized",
        `run as the operator or a session of ${apps.join(", ")}`,
      );
    }
    throw error;
  }
}

/**
 * Move the apps `names`, or every app without one, from the workspace `source` to that of `context`.
 * The same call finishes an interrupted move. `wrote` is a test hook, called with the name of each
 * write.
 */
export async function moveApps(
  context: StoreServiceContext,
  source: Layout,
  names: readonly string[],
  wrote: (step: string) => void = () => {},
): Promise<MoveOutput> {
  const target = context.layout;
  const from = { ...context, layout: source };
  const [sourceRoot, targetRoot] = [realpathSync(source.root), realpathSync(target.root)];
  if (sourceRoot === targetRoot) {
    throw new StoreError("move-same-workspace");
  }
  return withStore(from, (store) =>
    withStore(context, async (targetStore) => {
      const pending = pendingMove(source, store);
      const apps = movedApps(source.config, pending, names, targetRoot);
      // A resumed move reads a registry that may still hold sessions of the apps.
      const registry =
        pending === undefined && existsSync(source.registryFile)
          ? currentRegistry(from)
          : writtenRegistry(source);
      const actor = mover(from, registry, apps);
      const sessions = (registry?.sessions ?? []).filter(({ crew }) =>
        apps.some((app) => appKey(app, crew)),
      );
      const states = await sessionStates(from, sessions);
      const busy = [...states].filter(([, state]) => reachable(state)).map(([name]) => name);
      if (busy.length > 0) {
        throw new ReasonedStoreError("session-running", busy.join(", "));
      }
      refusePendingMove(target, targetStore);
      return withBothLocked(
        { layout: source, root: sourceRoot, store },
        { layout: target, root: targetRoot, store: targetStore },
        (one, two) =>
          applyMove(
            context,
            { source: one, target: two },
            { actor, apps, pending, registry, sessions },
            wrote,
          ),
      );
    }),
  );
}
