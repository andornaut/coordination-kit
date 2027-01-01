// Move projects from one workspace of this machine to another. The settings, sessions, open
// questions, unread messages and started work of a project move; its older history stays. Every
// refusal comes before the first write. Two workspaces cannot change at once, so a private plan
// file holds what moves: the event that ends the items in the store they leave commits it, and each
// later step does nothing when it is already done, so a rerun finishes them.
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
import { parseAddress, sessionLabel } from "../core/address.ts";
import { command } from "../core/cli/command.ts";
import { withProjectNames } from "../core/configuration/findWorkspace.ts";
import {
  projectInstructionsPath,
  roleInstructionsPath,
} from "../core/configuration/instructions.ts";
import {
  CONFIG_FILE_NAME,
  type Layout,
  loadLayout,
  STATE_DIR_NAME,
  validateConfig,
  type WorkspaceConfig,
} from "../core/configuration/layout.ts";
import { fsyncDirectory, writeJsonDurable } from "../core/files/durable.ts";
import type { LockHandle } from "../core/files/lock.ts";
import { type GitRunner, repositoryTop, systemGit } from "../core/git.ts";
import { ValidationError } from "../core/validate.ts";
import { earlierRoots, recordEarlierRoots } from "../launch/index.ts";
import type { Registry, SessionRecord } from "../registry/schema.ts";
import {
  projectKey,
  readRegistry,
  removeFromRegistry,
  updateRegistry,
  writtenRegistry,
} from "../registry/store.ts";
import { refuseOneOffs } from "../store/addresses.ts";
import {
  registry as currentRegistry,
  type StoreServiceContext,
  withStore,
} from "../store/context.ts";
import type { Store } from "../store/db.ts";
import {
  arrivalRoots,
  arriveProjects,
  departProjects,
  hasMove,
  moveFile,
  movePending,
  type MovePlan,
  openMovedItems,
  pendingMove,
  refusePendingMove,
  takenItem,
} from "../store/moves.ts";
import { callerIn, OPERATOR_ACTOR, rootCaller } from "../store/sessions/identity.ts";
import { reachable, sessionStates } from "../store/sessions/running.ts";
import {
  type Actor,
  projectUnknown,
  ReasonedStoreError,
  reasonLine,
  StoreError,
} from "../store/types.ts";
import { withoutProjects, withUnchangedConfig, writeConfig } from "./configEdit.ts";
import { refuseTakenProjects } from "./namedWorkspace.ts";
import { applyCheckout, checkoutPlan, workspaceCheckouts } from "./setup/checkouts.ts";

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
  readonly workspace: string;
  readonly projects: readonly { readonly project: string; readonly path: string }[];
  readonly sessions: readonly string[];
  readonly messages: readonly string[];
  readonly questions: readonly string[];
  /** The started work items, as `PROJECT:WORK_ID`. */
  readonly work: readonly string[];
  /** The instruction files copied to the other workspace. */
  readonly copied: readonly string[];
  /** The moved projects whose checkout cannot be read, so that its exclude file is unchanged. */
  readonly unavailable: readonly string[];
  /** The command that reads the messages that stay. */
  readonly history: string;
  /** The configurations the move changed. */
  readonly config: readonly string[];
  /** The configuration removed because every project moved, else null. */
  readonly removedConfig: string | null;
  readonly next: readonly string[];
  readonly resumed: boolean;
}

/** `path` in `root`, resolved to its real path when it exists. */
export function realPath(root: string, path: string): string {
  const absolute = resolve(root, path);
  return existsSync(absolute) ? realpathSync(absolute) : absolute;
}

/**
 * Run `body` under both registry locks, taken in path order so that opposite moves cannot deadlock.
 */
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

export const blocked = (reason: string) =>
  new ReasonedStoreError("move-blocked", reasonLine(reason));

/** Refuse a project that something of its workspace, which keeps other projects, depends on. */
function checkSeparable(git: GitRunner, { layout, root }: Side, projects: readonly string[]): void {
  const { config } = layout;
  const staying = Object.keys(config.projects).filter((project) => !projects.includes(project));
  if (staying.length === 0) {
    return;
  }
  if (config.coordinator !== undefined && projects.includes(config.coordinator)) {
    throw blocked(`coordinator in ${layout.configFile} names ${config.coordinator}`);
  }
  const notified = config.launch.delivery?.notify?.find((address) =>
    projects.includes(parseAddress(address).project),
  );
  if (notified !== undefined) {
    throw blocked(`launch.delivery.notify in ${layout.configFile} names ${notified}`);
  }
  for (const { folder, projects: sharing } of workspaceCheckouts(git, layout).checkouts) {
    const project = sharing.find((id) => projects.includes(id));
    const other = sharing.find((id) => staying.includes(id));
    if (project !== undefined && (folder === root || other !== undefined)) {
      const by = folder === root ? "its workspace" : other;
      throw blocked(`${project} shares the checkout ${folder} with ${by}, which stays`);
    }
  }
}

/**
 * The projects' configuration entries with paths from the new root. Instructions inside a moved
 * checkout stay there; other ones, such as those in this root's `docs/roles`, are copied.
 */
function movedEntries(source: Side, target: Side, projects: readonly string[]) {
  const { config } = source.layout;
  const places = projects.map((project) => realPath(source.root, config.projects[project]!.path));
  const copies: { from: string; to: string }[] = [];
  const entries = projects.map((project, index): [string, Raw] => {
    const raw = (source.raw.projects as Record<string, Raw>)[project]!;
    const entry: Raw = { ...raw, path: relative(target.root, places[index]!) || "." };
    const paths = (
      root: string,
      configured: Pick<WorkspaceConfig, "projects" | "instructionsRoot">,
    ) =>
      [
        projectInstructionsPath(root, configured, project),
        ...config.projects[project]!.roles.map((address) =>
          roleInstructionsPath(root, configured, address),
        ),
      ].filter((path) => path !== null);
    const files = paths(source.root, config);
    const folder = dirname(files[0]!);
    if (places.some((place) => folder === place || folder.startsWith(`${place}/`))) {
      if (raw.instructionsRoot !== undefined || files.some((path) => existsSync(path))) {
        entry.instructionsRoot = relative(target.root, folder);
      }
      return [project, entry];
    }
    delete entry.instructionsRoot;
    const { instructionsRoot } = target.layout.config;
    const destinations = paths(target.root, {
      projects: {},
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
          reasonLine(`${to} differs from ${path}: set instructionsRoot of ${project} first`),
        );
      }
      copies.push({ from: path, to });
    }
    return [project, entry];
  });
  return { copies, entries: Object.fromEntries(entries) };
}

const withEntries = (raw: Raw, entries: MovePlan["entries"]): Raw => ({
  ...raw,
  projects: { ...(raw.projects as Raw), ...entries },
});

/**
 * Refuse a project ID, short name or session that the target has, and a project ID of a third
 * workspace.
 */
function checkNames(
  source: Side,
  target: Side,
  { entries, sessions }: Pick<MovePlan, "entries" | "sessions">,
) {
  refuseTakenProjects(
    Object.keys(entries),
    [source.root, target.root],
    "rename the project in one of them first",
  );
  const project = Object.keys(entries).find((id) =>
    Object.hasOwn(target.layout.config.projects, id),
  );
  if (project !== undefined) {
    throw new ReasonedStoreError("name-taken", project);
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

/** A new move of `projects`, refused when the target cannot take them. */
function planMove(
  git: GitRunner,
  source: Side,
  target: Side,
  projects: readonly string[],
  sessions: readonly SessionRecord[],
): MovePlan {
  checkSeparable(git, source, projects);
  const registry = readRegistry(source.layout);
  projects.forEach((project) => refuseOneOffs(registry, project));
  const move = { from: source.root, id: randomUUID() as string, projects };
  const moved = { ...movedEntries(source, target, projects), sessions };
  checkNames(source, target, moved);
  const items = openMovedItems(source.store, target.store, move, sessions);
  const taken = takenItem(target.store, items);
  if (taken !== undefined) {
    throw new ReasonedStoreError("item-taken", taken);
  }
  return { ...move, ...items, ...moved, followUp: false, to: target.root };
}

/**
 * Keep the history of a workspace without projects readable: `moved` is a root with the same state.
 */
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
        ({ address, conversation, harness, name }) =>
          name === session.name ||
          (harness === session.harness &&
            (conversation === session.conversation || address === session.address)),
      ),
  );
  if (missing.length > 0) {
    const add = (draft: { sessions: unknown[] }) => {
      draft.sessions.push(...structuredClone(missing));
    };
    updateRegistry(context.clock, joined, null, add, { held: lock });
  }
}

/**
 * Remove the projects from the workspace they leave: wake files, sessions, then the configuration.
 */
function removeProjects(
  context: StoreServiceContext,
  { layout, lock, raw }: Side,
  projects: readonly string[],
  sessions: readonly SessionRecord[],
  wrote: (step: string) => void,
): boolean {
  for (const { name } of sessions) {
    for (const path of sessionWakeFiles(layout, name)) {
      rmSync(path, { force: true });
    }
  }
  for (const project of projects) {
    removeFromRegistry(
      context.clock,
      layout,
      undefined,
      (address) => projectKey(project, address),
      { held: lock },
    );
  }
  wrote("source registry");
  const next = withoutProjects(raw, projects);
  const empty = Object.keys(next.projects as object).length === 0;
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
  readonly projects: readonly string[];
  readonly pending: MovePlan | undefined;
  readonly registry: Registry | undefined;
  readonly sessions: readonly SessionRecord[];
}

/** Every write of a move, under both registry locks. `wrote` is called after each. */
function applyMove(
  context: StoreServiceContext,
  sides: { readonly source: Side; readonly target: Side },
  { actor, pending, projects, registry, sessions }: MoveInput,
  wrote: (step: string) => void,
): MoveOutput {
  const { source } = sides;
  if (writtenRegistry(source.layout)?.revision !== registry?.revision) {
    throw new StoreError("registry-conflict");
  }
  const git = systemGit(context.env);
  const plan = pending ?? planMove(git, source, sides.target, projects, sessions);
  const raw = withEntries(sides.target.raw, plan.entries);
  const config = validateConfig(raw, sides.target.layout.configFile);
  const { checkouts, unavailable } = workspaceCheckouts(git, { config, root: plan.to }, plan.from);
  const excludes = checkouts
    .filter(({ projects: ids }) => ids.some((id) => projects.includes(id)))
    .map(({ folder }) => checkoutPlan(git, folder));

  const record = (move: MovePlan) => {
    departProjects(source.store, OPERATOR_ACTOR, move);
    wrote("source journal");
    arriveProjects(sides.target.store, actor, move);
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
    // What the roles got here since the interruption.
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
  // Without a start since an earlier move, Codex has the conversations under a root before this one.
  const roots = earlierRoots(join(source.layout.varDir, "launch"));
  recordEarlierRoots(plan.to, [...roots, plan.from], "project-roots");
  wrote("target registry");
  excludes.forEach(applyCheckout);
  wrote("checkouts");
  const empty = removeProjects(context, source, projects, joining, wrote);
  rmSync(moveFile(source.layout), { force: true });

  const { configFile, varDir } = source.layout;
  const history = empty ? archiveRoot(varDir) : source.root;
  const ids = (list: "messages" | "questions" | "work") => [
    ...new Set(plans.flatMap((each) => each[list])),
  ];
  return {
    config: [sides.target.layout.configFile, ...(empty ? [] : [configFile])],
    copied: plan.copies.map(({ to }) => to),
    from: plan.from,
    history: command(context.entry, history, "msg history"),
    messages: ids("messages"),
    next: [
      // One project more or less than one changes the names of the tmux sessions, and a plain start moves
      // the windows.
      command(
        context.entry,
        plan.to,
        Object.keys(config.projects).length - projects.length === 1
          ? "session start"
          : `session start ${projects.join(" ")}`,
      ),
      ...(Object.keys(withoutProjects(source.raw, projects).projects as object).length === 1 &&
      (writtenRegistry(source.layout)?.sessions.length ?? 0) > 0
        ? [command(context.entry, plan.from, "session start")]
        : []),
    ],
    projects: projects.map((project) => ({
      path: resolve(plan.to, config.projects[project]!.path),
      project,
    })),
    questions: ids("questions"),
    removedConfig: empty ? configFile : null,
    resumed: pending !== undefined,
    schema: 1,
    sessions: joining.map(({ name }) => name),
    unavailable: unavailable
      .map(({ project }) => project)
      .filter((project) => projects.includes(project)),
    work: ids("work"),
    workspace: plan.to,
  };
}

/** The projects to move: those named, or all; an interrupted move finishes only as it began. */
function movedProjects(
  config: WorkspaceConfig,
  pending: MovePlan | undefined,
  names: readonly string[],
  to: string,
): readonly string[] {
  const projects = names.length === 0 ? Object.keys(config.projects) : [...new Set(names)];
  if (pending !== undefined) {
    if (
      pending.to !== to ||
      !isDeepStrictEqual([...pending.projects].sort(), [...projects].sort())
    ) {
      throw movePending(pending);
    }
    return pending.projects;
  }
  const unknown = projects.find((project) => !Object.hasOwn(config.projects, project));
  if (unknown !== undefined) {
    throw projectUnknown(unknown);
  }
  return projects;
}

/**
 * The interrupted move into the workspace of `context` that brings a project of one of `checkouts`, or
 * any without them.
 * Its checkouts may already name this workspace, whose store names the ones that projects came
 * from.
 */
export async function interruptedMove(
  context: StoreServiceContext,
  checkouts?: readonly string[],
): Promise<{ readonly projects: readonly string[]; readonly source: Layout } | undefined> {
  const roots = await withStore(context, (store) => arrivalRoots(store), { existingOnly: true });
  for (const root of roots.filter((path) => existsSync(join(path, CONFIG_FILE_NAME)))) {
    const source = loadLayout(root);
    // eslint-disable-next-line no-await-in-loop -- the first match ends the search
    const plan = await withStore(
      { ...context, layout: source },
      (store) => pendingMove(source, store),
      { existingOnly: true },
    );
    const projects =
      plan === undefined
        ? []
        : checkouts === undefined
          ? plan.projects
          : projectsAt(plan.to, plan.entries, checkouts);
    if (plan?.to === realpathSync(context.layout.root) && projects.length > 0) {
      return { projects, source };
    }
  }
  return undefined;
}

/**
 * The IDs of the `projects` of the workspace at `root` that are in one of `checkouts`, real paths.
 */
export function projectsAt(
  root: string,
  projects: Readonly<Record<string, { readonly path?: unknown }>>,
  checkouts: readonly string[],
): string[] {
  return Object.keys(projects).filter((project) => {
    const top = repositoryTop(realPath(root, projects[project]!.path as string));
    return top !== null && checkouts.includes(top);
  });
}

/**
 * Move the projects `names`, or every project without one, from the workspace `source` to that of
 * `context`. The same call finishes an interrupted move. `wrote` is a test hook, called with the
 * name of each write.
 */
export async function moveProjects(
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
  // The operator or a session of the receiving workspace's coordinator.
  const actor = callerIn(writtenRegistry(target), context.env);
  rootCaller(target, actor);
  return withStore(from, (store) =>
    withStore(context, async (targetStore) => {
      const pending = pendingMove(source, store);
      const projects = movedProjects(source.config, pending, names, targetRoot);
      // A resumed move reads a registry that may still hold sessions of the projects.
      const registry =
        pending === undefined && existsSync(source.registryFile)
          ? currentRegistry(from)
          : writtenRegistry(source);
      const sessions = (registry?.sessions ?? []).filter(({ address }) =>
        projects.some((project) => projectKey(project, address)),
      );
      const states = await sessionStates(from, sessions);
      const busy = sessions.filter(({ name }) => reachable(states.get(name)!)).map(sessionLabel);
      if (busy.length > 0) {
        throw new ReasonedStoreError(
          "session-running",
          reasonLine(`stop first with session stop: ${busy.join(", ")}`),
        );
      }
      refusePendingMove(target, targetStore);
      return withBothLocked(
        { layout: source, root: sourceRoot, store },
        { layout: target, root: targetRoot, store: targetStore },
        (one, two) =>
          withProjectNames(() =>
            applyMove(
              context,
              { source: one, target: two },
              { actor, pending, projects, registry, sessions },
              wrote,
            ),
          ),
      );
    }),
  );
}
