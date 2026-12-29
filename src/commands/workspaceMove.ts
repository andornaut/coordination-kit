// `workspace move PATH`: move this workspace with its whole store to another folder. The old workspace works
// unchanged until the other folder has a verified copy of the state folder. A private plan file in the old
// one then switches over: the old store takes no more events, and a rerun finishes the later steps, each of
// which does nothing when it is already done. The old state folder is never deleted: it goes aside, with the
// configuration last.
import {
  accessSync,
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import { usesCommand } from "../../extensions/pi-roam/root.ts";
import { sessionLabel } from "../core/address.ts";
import { command } from "../core/cli/command.ts";
import type { Handler } from "../core/cli/io.ts";
import { VERSION } from "../core/cli/version.ts";
import { rememberWorkspace, withProjectNames } from "../core/configuration/findWorkspace.ts";
import {
  projectInstructionsPath,
  roleInstructionsPath,
} from "../core/configuration/instructions.ts";
import {
  CONFIG_FILE_NAME,
  coordinatorProject,
  type Layout,
  layoutPaths,
  loadLayout,
  STATE_DIR_NAME,
  validateConfig,
} from "../core/configuration/layout.ts";
import { foreignPart, foreignPath } from "../core/configuration/owner.ts";
import { linkFile, repositoryTop, workspaceOf } from "../core/configuration/workspaceLink.ts";
import { errorMessage } from "../core/errors.ts";
import {
  fsyncDirectory,
  isTempOf,
  readJsonIfExists,
  realpathIfExists,
  writeDurable,
  writeJsonDurable,
} from "../core/files/durable.ts";
import { type GitRunner, isIgnored, systemGit } from "../core/git.ts";
import { isRecord } from "../core/validate.ts";
import {
  type DeliveryMove,
  type LaunchProblem,
  LaunchRefusal,
  moveDelivery,
  movePiRoamProject,
  recordEarlierRoot,
  type SystemPorts,
  whileReplaceable,
} from "../launch/index.ts";
import { writtenRegistry } from "../registry/store.ts";
import { type StoreServiceContext, withStore } from "../store/context.ts";
import { READ_ONLY_CLOCK, Store, storePath, workspaceMoveFile } from "../store/db.ts";
import { movePending, pendingMove, refusePendingMove } from "../store/moves.ts";
import { callerIn, rootCaller } from "../store/sessions/identity.ts";
import { reachable, sessionStates } from "../store/sessions/running.ts";
import { type JournalHead, ReasonedStoreError, reasonLine } from "../store/types.ts";
import { configText, exists, withUnchangedConfig } from "./configEdit.ts";
import { blocked, interruptedMove, realPath } from "./move.ts";
import { workspaceMoveText } from "./sessionText.ts";
import { applyCheckout, checkoutPlan, workspaceCheckouts } from "./setup/checkouts.ts";
import {
  type InitPorts,
  isKitCheckout,
  lastingEntry,
  namesDeliveryKit,
  npmInstall,
  pinningOf,
} from "./setup/pin.ts";
import { assertIgnored, projectCheckout } from "./setup/scaffold.ts";
import { storeVerb } from "./store/context.ts";

type Raw = Record<string, unknown>;
type MoveContext = StoreServiceContext & { readonly cwd: string };

/** What the switch records in the old state folder, for the steps after it. */
interface Plan {
  readonly schema: 1;
  readonly to: string;
  /** The raw configuration for `to`. */
  readonly config: Raw;
  /** The instruction files to copy. */
  readonly copies: readonly { readonly from: string; readonly to: string }[];
  /** Whether Delivery Kit moves its own state. */
  readonly delivery: boolean;
  /** The version of the kit installed at `to`, or null when the workspace pins none. */
  readonly kit: string | null;
  /** The folder in the old state folder that keeps the old state. */
  readonly retired: string;
  /** The last event of the copied store. */
  readonly head: JournalHead;
  /** Whether the workspace had a registry. */
  readonly registry: boolean;
}

export interface WorkspaceMoveOutput {
  readonly schema: 1;
  readonly from: string;
  readonly workspace: string;
  readonly config: string;
  /** The project that administers the workspace, or null. */
  readonly coordinator: string | null;
  /** The project at the old folder, or null when it was none. */
  readonly project: string | null;
  /** The version of the kit installed at the new folder, or null. */
  readonly kit: string | null;
  readonly copied: readonly string[];
  /** The projects whose checkout cannot be read, so that its link is unchanged. */
  readonly unavailable: readonly string[];
  /** The old configuration, which is gone from its place. */
  readonly removedConfig: string;
  /** The folder that keeps the old state and configuration. */
  readonly retired: string;
  /** The lines that the new folder's .gitignore lacks. */
  readonly ignore: readonly string[];
  /** Whether the workspace manages the delivery runner. */
  readonly delivery: boolean;
  /** Where the state of Delivery Kit is now: at the new folder, still at the old one, or null without any. */
  readonly deliveryState: "moved" | "stayed" | null;
  /** The warnings of Delivery Kit about the move, and what did not follow it in Pi Roam. */
  readonly warnings: readonly LaunchProblem[];
  /** The changed files that Git tracks, without the removed configuration. */
  readonly commit: readonly string[];
  readonly next: readonly string[];
  readonly resumed: boolean;
}

const stateDirectory = (root: string): string => join(root, STATE_DIR_NAME);
/** The copy in progress. Until the switch it is worth nothing, and each run starts it again. */
const arriving = (root: string): string => join(stateDirectory(root), "arriving");
/** The state folder of Delivery Kit in a workspace root. */
const DELIVERY_STATE = ".delivery-kit";
/** What names the old root in the new folder, from the first change until the last. */
const arrivalFile = (root: string): string => join(stateDirectory(root), "workspace-arriving.json");

const isPlan = (value: unknown): value is Plan =>
  isRecord(value) &&
  value.schema === 1 &&
  typeof value.to === "string" &&
  isAbsolute(value.to) &&
  typeof value.retired === "string" &&
  /^retired-\w+$/u.test(value.retired) &&
  isRecord(value.config) &&
  isRecord(value.head) &&
  Array.isArray(value.copies);

/** The plan of the move away from `root`, if one is pending. That of another user is refused before it is read. */
function planOf(root: string): Plan | undefined {
  const file = workspaceMoveFile(layoutPaths(root));
  const foreign = foreignPath(root, STATE_DIR_NAME, relative(root, file));
  if (foreign !== null) {
    throw blocked(`another user owns ${foreign}`);
  }
  const plan = readJsonIfExists(file);
  if (plan !== undefined && !isPlan(plan)) {
    throw blocked(`${file} is not the plan of a move`);
  }
  return plan;
}

/**
 * The old root of the workspace that a move is bringing to `root`, or null. The file of a move whose very last
 * step was interrupted counts as none: once `root` has its configuration, only a plan makes a move pending.
 */
export function arrivingFrom(root: string): string | null {
  const arrival = readJsonIfExists(arrivalFile(root)) as { readonly from: string } | undefined;
  const pending =
    arrival !== undefined &&
    (planOf(arrival.from)?.to === root ||
      (exists(layoutPaths(arrival.from).configFile) && !exists(layoutPaths(root).configFile)));
  return pending ? arrival.from : null;
}

/**
 * Where the workspace of `folder` went when a move stopped between its last steps, which left only its plan
 * there, or null. The plan says which copy of the kit runs, so it counts as a configuration there would, and
 * only when the new root names `folder` in return.
 */
export function movedTo(folder: string): string | null {
  if (exists(layoutPaths(folder).configFile)) {
    return null;
  }
  try {
    const to = planOf(folder)?.to;
    return to !== undefined && foreignPart(to) === null && arrivingFrom(to) === realpathSync(folder)
      ? to
      : null;
  } catch {
    return null;
  }
}

/**
 * Refuse until the move to `root` ends. A rerun looks for the event that the store had, which `store prune`
 * could remove, and needs stopped sessions and no state of a delivery runner that started there.
 */
export function refuseArriving(root: string): void {
  if (arrivingFrom(realpathSync(root)) !== null) {
    throw new ReasonedStoreError(
      "move-pending",
      reasonLine(`finish it first: workspace move ${root}`),
    );
  }
}

/** Whether the state folder at `root` has nothing but what a move left that was just starting. */
const isUnusedState = (root: string): boolean =>
  readdirSync(stateDirectory(root)).every((name) => isTempOf(arrivalFile(root), name));

/**
 * Whether the entry `name` of the state folder at `root` stays there: the link of a checkout to its
 * workspace, what earlier moves left, and the files of a move itself. Everything else belongs to the
 * workspace, files that the kit does not know included.
 */
const stays = (root: string, name: string): boolean =>
  [linkFile(root), arriving(root), arrivalFile(root), workspaceMoveFile(layoutPaths(root))]
    .map((path) => basename(path))
    .includes(name) || name.startsWith("retired-");

/** The entries of the state folder at `root` that move. A lock is of its folder and is made again. */
const movingEntries = (root: string): string[] =>
  readdirSync(stateDirectory(root)).filter((name) => !stays(root, name) && !name.endsWith(".lock"));

/** The real path of `path`, of which the last parts need not exist. */
const realFolder = (path: string): string =>
  realpathIfExists(path) ?? join(realFolder(dirname(path)), basename(path));

const isInside = (path: string, folder: string): boolean =>
  path === folder || path.startsWith(`${folder}/`);

/**
 * Refuse a folder `to` that cannot take the workspace at `from`: it is a project's checkout, or an empty
 * folder that may have a repository. `installs` says whether it gets a node_modules.
 */
function checkFolder(git: GitRunner, layout: Layout, from: string, to: string, installs: boolean) {
  if (to === from) {
    throw blocked(`the workspace is in ${to} already`);
  }
  if (exists(to) && !statSync(to).isDirectory()) {
    throw blocked(`${to} is no folder`);
  }
  const state = stateDirectory(to);
  if (exists(state) && !lstatSync(state).isDirectory()) {
    throw new ReasonedStoreError(
      "path-conflict",
      reasonLine(`move ${state} away: it is a link or a file, and the state needs a folder`),
    );
  }
  if ((installs || !usesCommand(from)) && exists(to) && isKitCheckout(to)) {
    throw blocked(
      `${to} is the checkout of Coordination Kit, which cannot install itself: ${
        usesCommand(from)
          ? "Delivery Kit needs a copy there"
          : `set "kit": "path" in ${layout.configFile} first`
      }`,
    );
  }
  if (exists(join(to, CONFIG_FILE_NAME))) {
    throw new ReasonedStoreError("project-root-conflict", reasonLine(`${to} is a workspace`));
  }
  const arrival = arrivingFrom(to);
  if (arrival !== null && arrival !== from) {
    throw new ReasonedStoreError(
      "project-root-conflict",
      reasonLine(
        `the workspace ${arrival} is moving there: finish that first, or delete ${arrivalFile(to)}`,
      ),
    );
  }
  const { checkouts } = workspaceCheckouts(git, layout);
  if (checkouts.some(({ folder }) => folder === to)) {
    assertIgnored(git, to, installs);
  } else {
    const names = exists(to) ? readdirSync(to) : [];
    if (names.includes(".git")) {
      projectCheckout(git, to);
      const owner = workspaceOf(to);
      if (owner !== null && owner !== from) {
        throw new ReasonedStoreError(
          "project-root-conflict",
          reasonLine(`${to} is a project of the workspace ${owner}`),
        );
      }
    } else if (repositoryTop(to) !== null) {
      throw blocked(`${to} is inside the repository ${repositoryTop(to)}`);
    }
    const own = [
      ...[".git", ".gitignore"],
      ...(arrival !== null || (names.includes(STATE_DIR_NAME) && isUnusedState(to))
        ? [STATE_DIR_NAME]
        : []),
      // An interrupted move can have installed the kits.
      ...(arrival === null ? [] : ["package.json", "package-lock.json", "node_modules"]),
    ];
    if (names.some((name) => !own.includes(name))) {
      throw blocked(`${to} has files and is no project of the workspace: run project add first`);
    }
  }
  const taken = [
    ...(arrival === null ? [basename(arriving(to))] : []),
    ...movingEntries(from),
  ].find((name) => exists(join(stateDirectory(to), name)));
  if (taken !== undefined) {
    throw new ReasonedStoreError(
      "path-conflict",
      reasonLine(`move ${join(stateDirectory(to), taken)} away: the workspace brings its own`),
    );
  }
}

/**
 * Refuse a file `copy` in `to` that could not be written there, or whose folders could not be made. A link
 * among them could lead out of `to`.
 */
function checkCreatable(to: string, copy: string): void {
  let folder = dirname(to);
  while (!exists(folder)) {
    folder = dirname(folder);
  }
  for (const part of relative(folder, copy).split("/")) {
    const path = join(folder, part);
    if (!exists(path)) {
      break;
    }
    if (!lstatSync(path).isDirectory()) {
      throw new ReasonedStoreError(
        "path-conflict",
        reasonLine(`move ${path} away: the workspace brings ${copy}`),
      );
    }
    folder = path;
  }
  try {
    accessSync(folder, constants.W_OK | constants.X_OK);
  } catch {
    throw new ReasonedStoreError(
      "path-conflict",
      reasonLine(`make ${folder} writable: the workspace brings ${copy}`),
    );
  }
}

/**
 * The configuration for `to`, and the instruction files that go along: those in a folder of the old root
 * that is not the project's own. Any other instructions folder stays, and its path is rewritten.
 */
function movedConfig(layout: Layout, raw: Raw, from: string, to: string) {
  const { config } = layout;
  const copies = new Map<string, string>();
  const rewritten = (path: string) => relative(to, path) || ".";
  const goes = (folder: string) => isInside(folder, from) && !isInside(folder, to);
  const arrived = (path: string) => (goes(path) ? join(to, relative(from, path)) : path);
  const projects = Object.entries(raw.projects as Record<string, Raw>).map(
    ([id, entry]): [string, Raw] => {
      const place = realPath(from, config.projects[id]!.path);
      const next: Raw = { ...entry, path: rewritten(place) };
      const files = [
        projectInstructionsPath(from, config, id),
        ...config.projects[id]!.roles.map((role) => roleInstructionsPath(from, config, role)),
      ].filter((path) => path !== null);
      const folder = dirname(files[0]!);
      const own = entry.instructionsRoot !== undefined;
      const stayed = own && isInside(folder, place);
      if (goes(folder) && !stayed) {
        files.filter((path) => existsSync(path)).forEach((path) => copies.set(path, arrived(path)));
      }
      if (own) {
        next.instructionsRoot = rewritten(stayed ? folder : arrived(folder));
      }
      return [id, next];
    },
  );
  for (const [path, copy] of copies) {
    // One that cannot be read ends the move here, before its first change.
    if (!statSync(path).isFile()) {
      throw new ReasonedStoreError("path-conflict", reasonLine(`${path} is no file`));
    }
    const text = readFileSync(path);
    if (!existsSync(copy)) {
      checkCreatable(to, copy);
    } else if (!statSync(copy).isFile() || !readFileSync(copy).equals(text)) {
      throw new ReasonedStoreError(
        "instructions-conflict",
        reasonLine(`${copy} differs from ${path}: make them the same first`),
      );
    }
  }
  const shared = config.instructionsRoot && resolve(from, config.instructionsRoot);
  // Without the key, a project in the new folder would administer the workspace.
  const coordinator = coordinatorProject(layout);
  const next: Raw = {
    ...raw,
    ...(shared ? { instructionsRoot: rewritten(arrived(shared)) } : {}),
    projects: Object.fromEntries(projects),
    ...(coordinator === null ? {} : { coordinator }),
  };
  validateConfig(next, layout.configFile);
  return { config: next, copies: [...copies].map(([path, copy]) => ({ from: path, to: copy })) };
}

/** Refuse while a session of the workspace runs or may run, or a move of projects is interrupted. */
async function checkIdle(context: MoveContext): Promise<void> {
  const { env, layout } = context;
  const registry = writtenRegistry(layout);
  rootCaller(layout, callerIn(registry, env));
  const sessions = registry?.sessions ?? [];
  const states = await sessionStates(context, sessions);
  const busy = sessions.filter(({ name }) => reachable(states.get(name)!)).map(sessionLabel);
  if (busy.length > 0) {
    throw new ReasonedStoreError(
      "session-running",
      reasonLine(
        "stop first with session stop --all, and --now for one with a pending question, " +
          `which goes along: ${busy.join(", ")}`,
      ),
    );
  }
  await withStore(context, (store) => refusePendingMove(layout, store), { existingOnly: true });
  const arrival = await interruptedMove(context);
  if (arrival !== undefined) {
    const { source } = arrival;
    await withStore(
      { ...context, layout: source },
      (store) => {
        throw movePending(pendingMove(source, store)!);
      },
      { existingOnly: true },
    );
  }
}

/** Copy the state of `from` beside that of `to`, and verify the copy of `store`, which is locked. */
function copyState(store: Store, from: string, to: string): void {
  const copy = arriving(to);
  rmSync(copy, { force: true, recursive: true });
  mkdirSync(copy, { mode: 0o700 });
  for (const name of movingEntries(from)) {
    cpSync(join(stateDirectory(from), name), join(copy, name), {
      // The time of some files says when a session was started or stopped.
      preserveTimestamps: true,
      recursive: true,
      verbatimSymlinks: true,
    });
  }
  // Opening the copy checks its whole hash chain.
  const copied = Store.open(READ_ONLY_CLOCK, storePath({ varDir: copy }));
  const same = copied.head().hash === store.head().hash;
  copied.close();
  if (!same) {
    throw new Error(`the copy of the store in ${copy} is incomplete: run the command again`);
  }
}

/** Refuse to go on with `plan` unless `to` has the whole store and the registry: nothing old is touched before. */
function checkCopy(from: string, { head, registry, to }: Plan): void {
  /** Where the entry of the state folder is, before or after it left the copy. */
  const place = (path: (state: { varDir: string }) => string): string => {
    const arrived = path({ varDir: arriving(to) });
    return exists(arrived) ? arrived : path({ varDir: stateDirectory(to) });
  };
  let isWhole: boolean;
  try {
    const store = Store.open(READ_ONLY_CLOCK, place(storePath));
    const registryFile = place(({ varDir }) => join(varDir, "registry.json"));
    // The workspace may have worked at `to` since.
    isWhole =
      (head.seq === 0 || store.eventAt(head.seq)?.hash === head.hash) &&
      (!registry || writtenRegistry({ registryFile }) !== undefined);
    store.close();
  } catch {
    isWhole = false;
  }
  if (!isWhole) {
    throw blocked(
      `${to} has no whole copy of the store and the registry; the old state is intact in ${stateDirectory(from)}`,
    );
  }
}

/** Have the Delivery Kit installed at `to` move its state there. A failure leaves the move pending. */
function finishDelivery(env: NodeJS.ProcessEnv, from: string, to: string): DeliveryMove {
  let cause: string;
  try {
    const moved = moveDelivery(env, { at: to, from, to }, false);
    if (moved !== null) {
      return moved;
    }
    cause = `the one installed in ${to} lacks the command workspace move`;
  } catch (error) {
    cause = `${errorMessage(error)}${error instanceof LaunchRefusal ? ` (${error.code})` : ""}`;
  }
  throw new ReasonedStoreError(
    "move-pending",
    reasonLine(
      `settle why Delivery Kit did not move its state, then repeat workspace move ${to}: ${cause}`,
    ),
  );
}

interface Finish {
  readonly launch: SystemPorts;
  readonly resumed: boolean;
  readonly wrote: (step: string) => void;
}

/** The steps after the switch, each of which a rerun may find done. */
function finish(
  context: MoveContext,
  from: string,
  plan: Plan,
  { launch, resumed, wrote }: Finish,
): WorkspaceMoveOutput {
  const old = layoutPaths(from);
  const { copies, kit, to } = plan;
  const git = systemGit(context.env);
  const configFile = join(to, CONFIG_FILE_NAME);
  if (exists(arriving(to))) {
    for (const name of readdirSync(arriving(to))) {
      renameSync(join(arriving(to), name), join(stateDirectory(to), name));
    }
    rmdirSync(arriving(to));
  }
  recordEarlierRoot(to, from);
  wrote("state");
  for (const copy of copies.filter((file) => !existsSync(file.to) && existsSync(file.from))) {
    checkCreatable(to, copy.to);
    mkdirSync(dirname(copy.to), { recursive: true });
    writeDurable(copy.to, readFileSync(copy.from), { mode: 0o644 });
  }
  // An earlier move away from `to` can have ended before it removed its plan.
  rmSync(workspaceMoveFile(layoutPaths(to)), { force: true });
  // The same goes for an earlier move to `from` and the file that names its old root.
  rmSync(arrivalFile(from), { force: true });
  if (!exists(configFile)) {
    writeDurable(configFile, configText(plan.config), { mode: 0o644 });
  }
  rmSync(linkFile(to), { force: true });
  wrote("configuration");

  // The projects can have changed there since the plan.
  const { config } = loadLayout(to);
  const { checkouts, unavailable } = workspaceCheckouts(git, { config, root: to }, from);
  const delivers = namesDeliveryKit(to);
  // The second is there while Delivery Kit copies from another filesystem.
  const kitFolders = delivers ? [`${DELIVERY_STATE}/`, ".arriving-delivery-kit/"] : [];
  checkouts.forEach(({ folder }) => applyCheckout(checkoutPlan(git, folder, to, kitFolders)));
  wrote("links");
  // Its command asks this kit about the workspace at `to`, which waits for none of the locks held here.
  const delivery = plan.delivery ? finishDelivery(context.env, from, to) : null;
  wrote("delivery");

  const retired = join(old.varDir, plan.retired);
  const state = stateDirectory(retired);
  mkdirSync(state, { mode: 0o700, recursive: true });
  for (const name of readdirSync(old.varDir)) {
    // No command finds the sessions there: they are elsewhere now.
    const kept = join(state, name === basename(old.registryFile) ? "registry.old.json" : name);
    // A command that ran since the interruption can have made a folder again.
    if (!stays(from, name) && !exists(kept)) {
      renameSync(join(old.varDir, name), kept);
    }
  }
  wrote("old state");
  if (exists(old.configFile)) {
    renameSync(old.configFile, join(retired, CONFIG_FILE_NAME));
    fsyncDirectory(from);
  }
  wrote("old configuration");
  const projectAt = (folder: string) =>
    Object.keys(config.projects).find((id) => realPath(to, config.projects[id]!.path) === folder);
  // Its plugin refuses while the old root is a workspace.
  const inPiRoam = writtenRegistry(layoutPaths(to))?.sessions.some(
    ({ harness }) => harness === "pi-roam",
  );
  const roamWarnings = inPiRoam
    ? movePiRoamProject(launch, config.launch, { from, own: projectAt(to), root: to })
    : [];
  // Not earlier: until here two known workspaces have the same projects. A command at `to`, as Delivery Kit
  // runs one, can have recorded it already.
  rememberWorkspace(to);
  rmSync(workspaceMoveFile(old), { force: true });
  rmSync(arrivalFile(to), { force: true });

  const entry = lastingEntry(to, context.entry);
  return {
    commit: [
      configFile,
      ...(kit === null ? [] : ["package.json", "package-lock.json"].map((name) => join(to, name))),
      ...copies.map((copy) => copy.to),
    ],
    config: configFile,
    coordinator: coordinatorProject({ config }),
    copied: copies.map((copy) => copy.to),
    delivery: config.launch.delivery?.managed === true,
    deliveryState: exists(join(from, DELIVERY_STATE))
      ? "stayed"
      : delivery?.moved === true ||
          (resumed && delivery !== null && exists(join(to, DELIVERY_STATE)))
        ? "moved"
        : null,
    from,
    ignore: missingLines(git, to, [
      ...ignoredFolders(kit !== null),
      ...(delivers ? [`${DELIVERY_STATE}/`] : []),
    ]),
    kit,
    next: [command(entry, to, "check"), command(entry, to, "session start")],
    project: projectAt(from) ?? null,
    removedConfig: old.configFile,
    resumed,
    retired,
    schema: 1,
    unavailable: unavailable.map((each) => each.project),
    warnings: [...(delivery?.warnings ?? []), ...roamWarnings],
    workspace: to,
  };
}

const ignoredFolders = (installs: boolean) => [
  `${STATE_DIR_NAME}/`,
  ...(installs ? ["node_modules/"] : []),
];

/** The lines for `folders` that .gitignore at `root` lacks, whether or not the exclude file has them. */
const missingLines = (git: GitRunner, root: string, folders: readonly string[]): string[] =>
  folders
    .filter(
      (name) =>
        !isIgnored(git, root, name) ||
        !git(root, ["check-ignore", "--verbose", "--", name]).startsWith(".gitignore:"),
    )
    .map((name) => `/${name}`);

/**
 * Move the workspace of `context` to the folder `path`. The same call finishes an interrupted move.
 * `wrote` is a test hook, called with the name of each step.
 */
export async function moveWorkspace(
  context: MoveContext,
  path: string,
  ports: InitPorts,
  wrote: (step: string) => void = () => {},
): Promise<WorkspaceMoveOutput> {
  const { env, layout } = context;
  const root = realpathSync(layout.root);
  const to = realFolder(resolve(context.cwd, path));
  // A checkout whose link is changed already leads to the new folder, which names the old one.
  const arrival = arrivingFrom(root);
  const from = arrival !== null && planOf(arrival)?.to === root ? arrival : root;
  const pending = planOf(from);
  if (pending !== undefined) {
    rootCaller(layout, callerIn(writtenRegistry(layout), env));
    if (pending.to !== to) {
      throw new ReasonedStoreError(
        "move-pending",
        reasonLine(`finish it first: workspace move ${pending.to}`),
      );
    }
    if (foreignPart(to) !== null || arrivingFrom(to) !== from) {
      throw blocked(
        `${arrivalFile(to)} does not name ${from}, or another user owns the workspace there: restore that file`,
      );
    }
    // Sessions and the runner can have started since, at the root that had the configuration then.
    const used = [from, to].filter((each) => {
      const paths = layoutPaths(each);
      return exists(paths.configFile) && exists(storePath(paths));
    });
    for (const each of used) {
      // eslint-disable-next-line no-await-in-loop -- the first refusal ends the search
      await checkIdle({ ...context, layout: loadLayout(each) });
    }
    const old = layoutPaths(from);
    const complete = () => {
      checkCopy(from, pending);
      return finish(context, from, pending, { launch: ports.launch, resumed: true, wrote });
    };
    const unchanged = () =>
      exists(old.configFile)
        ? withUnchangedConfig(old, readFileSync(old.configFile), complete)
        : complete();
    return used.reduce<() => WorkspaceMoveOutput>(
      (operation, each) => () => whileReplaceable({ env, ...ports.launch }, each, operation),
      unchanged,
    )();
  }

  const before = readFileSync(layout.configFile);
  const git = systemGit(env);
  const raw = JSON.parse(before.toString("utf8")) as Raw;
  const install = pinningOf({ env }, from, to, ports);
  const planned = () => {
    checkFolder(git, layout, from, to, install !== null);
    return movedConfig(layout, raw, from, to);
  };
  const whileStopped = <T>(operation: () => T): T =>
    whileReplaceable({ env, ...ports.launch }, from, operation);
  await checkIdle(context);
  whileStopped(planned);
  const delivery =
    namesDeliveryKit(from) && moveDelivery(env, { at: from, from, to }, true) !== null;

  // The old workspace works on while npm installs, so what can refuse is checked again after it.
  const isProject = workspaceCheckouts(git, layout).checkouts.some(({ folder }) => folder === to);
  mkdirSync(to, { recursive: true });
  mkdirSync(stateDirectory(to), { mode: 0o700, recursive: true });
  writeJsonDurable(arrivalFile(to), { from, schema: 1 });
  wrote("arrival");
  mkdirSync(arriving(to), { mode: 0o700, recursive: true });
  if (!isProject) {
    if (!exists(join(to, ".git"))) {
      git(to, ["init", "--quiet"]);
    }
    applyCheckout(checkoutPlan(git, to, to, ignoredFolders(install !== null)));
    // A .gitignore there can take the exclude file back.
    assertIgnored(git, to, install !== null);
  }
  wrote("folder");
  const kit = install?.() ?? null;
  wrote("kit");

  await checkIdle(context);
  return withStore(context, (store) =>
    whileStopped(() =>
      store.transaction(() =>
        withUnchangedConfig(layout, before, () =>
          withProjectNames(() => {
            const { config, copies } = planned();
            copyState(store, from, to);
            wrote("copy");
            const stamp = context.clock().toISOString().replace(/[-:.]/gu, "");
            const plan: Plan = {
              config,
              copies,
              delivery,
              head: store.head(),
              kit,
              registry: exists(layout.registryFile),
              retired: `retired-${stamp}`,
              schema: 1,
              to,
            };
            writeJsonDurable(workspaceMoveFile(layout), plan);
            wrote("switch");
            return finish(context, from, plan, { launch: ports.launch, resumed: false, wrote });
          }),
        ),
      ),
    ),
  );
}

/** `workspace move PATH` with `ports`. */
export const workspaceMoveWith = (ports: InitPorts): Handler =>
  storeVerb(
    "workspace move",
    {},
    (context, _values, [path]) => moveWorkspace(context, path!, ports),
    workspaceMoveText,
    ["PATH"],
  );

export const workspaceMove = workspaceMoveWith({
  install: npmInstall,
  launch: {},
  version: VERSION,
});
