// `project rename` and `role rename` share this logic with `role add` and `role remove` when a role
// gains or loses a name. A rename updates coordination-kit.json, the registry and the instructions
// file. Role renames also update work files. Only sessions whose base changes must stop.
// The journal maps former names to current names when reading store history.
import {
  copyFileSync,
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import { sessionWakeFiles } from "../adapters/shared/wakeFile.ts";
import {
  parseAddress,
  RESERVED_ADDRESSES,
  sessionLabel,
  splitAddress,
  unknownAddress,
} from "../core/address.ts";
import { command } from "../core/cli/command.ts";
import type { Handler } from "../core/cli/io.ts";
import { withProjectNames } from "../core/configuration/findWorkspace.ts";
import {
  projectInstructionsPath,
  roleInstructionsPath,
} from "../core/configuration/instructions.ts";
import {
  type Layout,
  loadLayout,
  rootProject,
  validateConfig,
  type WorkspaceConfig,
} from "../core/configuration/layout.ts";
import { writeDurable } from "../core/files/durable.ts";
import type { LockHandle } from "../core/files/lock.ts";
import type { LaunchProblem, SystemPorts } from "../launch/index.ts";
import type { Registry } from "../registry/schema.ts";
import { sessionBase } from "../registry/sessions.ts";
import { renameRegistry, writtenRegistry } from "../registry/store.ts";
import { refuseOneOffName, refuseOneOffs } from "../store/addresses.ts";
import { registry as readRegistry, type StoreServiceContext, withStore } from "../store/context.ts";
import type { Store } from "../store/db.ts";
import { refusePendingMove } from "../store/moves.ts";
import { RENAME_KIND } from "../store/recorded.ts";
import {
  ownsProjectionRows,
  renamedKey,
  renameEventKey,
  renameRecorded,
  type RenameStep,
  type SessionMove,
} from "../store/renames.ts";
import { authorizeCaller, callerIn } from "../store/sessions/identity.ts";
import { reachable, sessionStates } from "../store/sessions/running.ts";
import {
  type Actor,
  projectUnknown,
  ReasonedStoreError,
  reasonLine,
  StoreError,
} from "../store/types.ts";
import { renamedOwners } from "../workfiles/owner.ts";
import { Usage } from "./args.ts";
import { exists, withNotify, withUnchangedConfig, writeConfig } from "./configEdit.ts";
import { refuseTakenProjects } from "./namedWorkspace.ts";
import { followInPiRoam } from "./piRoamProject.ts";
import { renameText } from "./sessionText.ts";
import { lastingEntry } from "./setup/pin.ts";
import { renamedShort } from "./setup/projects.ts";
import { storeVerb } from "./store/context.ts";

interface Plan extends RenameStep {
  /** The project the rename changes: FROM's project, which TO keeps for a role. */
  readonly project: string;
  /** Each configured address and its new key. */
  readonly roles: readonly { readonly from: string; readonly to: string }[];
  /** True when the configuration already names TO and only the rest remains. */
  readonly resumed: boolean;
  /** True when the sessions of the renamed roles keep their names, so they may run. */
  readonly keepSessions?: boolean;
}

/** One change of names, as `renameNames` applies it. */
interface NameChange {
  /** Check the names against the store and work out what changes. */
  readonly plan: (store: Store) => Plan;
  /** The raw configuration that names the result. */
  readonly config: (raw: Record<string, unknown>, step: Plan) => Record<string, unknown>;
  /**
   * Further state to rename under the locks, once the configuration and registry name the result.
   */
  readonly applied?: () => void;
  /** The command an unauthorized caller's refusal names, when it is not a rename. */
  readonly command?: string;
  /** The caller, once it may make the change; by default `authorize`. */
  readonly caller?: (registry: Registry | undefined) => Actor;
  /** Roles whose work files lose their `role` with those of a role that TO leaves without a name. */
  readonly dropped?: readonly string[];
}

/** A former name: one the journal records, or its project. */
function former(steps: readonly RenameStep[], name: string): boolean {
  return steps.some(
    ({ from: key }) => key === name || (!name.includes("/") && key.startsWith(`${name}/`)),
  );
}

/** Check the two names and work out what the rename changes. */
function plan(config: WorkspaceConfig, store: Store, from: string, to: string): Plan {
  const steps = store.renameSteps();
  [from, to].forEach(refuseOneOffName);
  const source = parseAddress(from);
  const target = parseAddress(to);
  if ((source.role === null) !== (target.role === null)) {
    throw new Usage("rename a project to a project, or PROJECT/ROLE to PROJECT/ROLE");
  }
  if (from === to) {
    throw new Usage("FROM and TO are the same");
  }
  if (source.role !== null && source.project !== target.project) {
    throw new Usage("a role keeps its project; rename the project separately");
  }
  if (RESERVED_ADDRESSES.includes(from) || RESERVED_ADDRESSES.includes(to)) {
    throw new StoreError("name-reserved");
  }
  const kind = source.role === null ? "project" : "role";
  const project = source.project;
  const configured = (name: string) =>
    kind === "project"
      ? Object.hasOwn(config.projects, name)
      : config.projects[project]?.roles.includes(name);
  if (!configured(from)) {
    // An interrupted rename leaves the configuration naming TO; FROM is renamed to nothing else.
    // A role step from a project ID is that of its only role, which `role add` named.
    const elsewhere = steps.some(
      (step) => step.kind === kind && step.from === from && step.to !== to,
    );
    if (configured(to) && !elsewhere) {
      const roles =
        kind === "project"
          ? config.projects[to]!.roles.map((key) => ({
              from: `${from}${key.slice(to.length)}`,
              to: key,
            }))
          : [{ from, to }];
      return { from, kind, project: kind === "project" ? to : project, resumed: true, roles, to };
    }
    if (kind === "project") {
      throw projectUnknown(from);
    }
    const all = Object.values(config.projects).flatMap(({ roles }) => roles);
    throw new ReasonedStoreError("address-unknown", reasonLine(unknownAddress(from, all)));
  }
  // History under a name stays its own: a project or role removed from the configuration keeps it.
  if (configured(to) || former(steps, to) || ownsProjectionRows(store.index, kind, to)) {
    throw new ReasonedStoreError("name-taken", to);
  }
  const roles = config.projects[project]!.roles.filter(
    (key) => renamedKey({ from, kind, to }, key) !== key,
  );
  return {
    from,
    kind,
    project,
    resumed: false,
    roles: roles.map((key) => ({ from: key, to: renamedKey({ from, kind, to }, key) })),
    to,
  };
}

/**
 * The sessions the rename gives new names: each session of a renamed role whose name is the role's
 * former base or `BASE-HARNESS`, under the new base with the same ending. A resumed rename may find
 * either name in the registry.
 */
function sessionMoves(
  config: WorkspaceConfig,
  registry: Registry | undefined,
  step: Plan,
): SessionMove[] {
  if (step.keepSessions === true) {
    return [];
  }
  // In a project with several roles the base has the `short`, and the sessions keep their keys.
  const entry =
    config.projects[step.kind === "project" && !step.resumed ? step.from : step.project];
  const project = (key: string) => parseAddress(key).project;
  const base = (key: string) => sessionBase({ projects: { [project(key)]: entry! } }, key);
  return step.roles.flatMap((move) => {
    const [from, to] = [base(move.from), base(move.to)];
    if (from === to) {
      return [];
    }
    return (registry?.sessions ?? []).flatMap(({ address, harness, name }) => {
      if (address !== move.from && address !== move.to) {
        return [];
      }
      const ending = [from, to]
        .map((prefix) => (name.startsWith(prefix) ? name.slice(prefix.length) : undefined))
        .find((rest) => rest === "" || rest === `-${harness}`);
      return ending === undefined ? [] : [{ from: `${from}${ending}`, to: `${to}${ending}` }];
    });
  });
}

/**
 * Refuse a rename whose new session name another role's session has (`session-name-taken`), or
 * while a renamed session runs or may run (`session-running`).
 */
async function checkSessions(
  context: StoreServiceContext,
  registry: Registry | undefined,
  step: Plan,
  moves: readonly SessionMove[],
): Promise<void> {
  const roles = new Set(step.roles.flatMap(({ from, to }) => [from, to]));
  const sessions = (registry?.sessions ?? []).filter(({ address }) => roles.has(address));
  const others = new Set(
    (registry?.sessions ?? []).filter(({ address }) => !roles.has(address)).map(({ name }) => name),
  );
  const taken = moves.find(({ to }) => others.has(to));
  if (taken !== undefined) {
    throw new ReasonedStoreError("session-name-taken", taken.to);
  }
  const named = new Set(moves.flatMap(({ from, to }) => [from, to]));
  const states = await sessionStates(
    context,
    sessions.filter(({ name }) => named.has(name)),
  );
  // Only a session known to run, or whose state is unknown, refuses; one assumed to run does not.
  const busy = sessions.filter(({ name }) => reachable(states.get(name)!)).map(sessionLabel);
  if (busy.length > 0) {
    throw new ReasonedStoreError(
      "session-running",
      reasonLine(`stop first with session stop: ${busy.join(", ")}`),
    );
  }
}

/** The raw configuration with the rename applied: keys and order otherwise as written. */
function renamedConfig(raw: Record<string, unknown>, step: RenameStep): Record<string, unknown> {
  const { from, kind, to } = step;
  const projects = raw.projects as Record<string, unknown>;
  const next = { ...withNotify(raw, (address) => renamedKey(step, address)) };
  if (kind === "project") {
    const entries = projects as Record<string, { short?: string }>;
    const renamed = { ...entries[from] };
    const short = renamedShort(entries, from, to);
    if (short === undefined) {
      delete renamed.short;
    } else {
      renamed.short = short;
    }
    next.projects = Object.fromEntries(
      Object.entries(projects).map(([id, other]) => (id === from ? [to, renamed] : [id, other])),
    );
    if (raw.coordinator === from) {
      next.coordinator = to;
    }
  } else {
    const { project, role } = splitAddress(from);
    const newRole = splitAddress(to).role;
    const entry = { ...(projects[project] as Record<string, unknown>) };
    entry.roles = (entry.roles as string[]).map((name) => (name === role ? newRole : name));
    if (entry.defaultRole === role) {
      entry.defaultRole = newRole;
    }
    next.projects = { ...projects, [project]: entry };
  }
  return next;
}

/** What the rename does with the instructions file of the renamed project or role. */
interface InstructionsMove {
  /** `copy` when another project or role has the former file too. */
  readonly action: "copy" | "move";
  readonly from: string;
  readonly to: string;
}

/**
 * The move of the instructions file that `config`, which names the result, expects under the new
 * name, or null without one. A file that is there already refuses, unless an interrupted rename
 * put it there.
 */
function instructionsMove(
  { root }: Layout,
  config: WorkspaceConfig,
  { from: former, kind, resumed, to: name }: Plan,
): InstructionsMove | null {
  const oldName = kind === "project" ? former : splitAddress(former).role;
  const to =
    kind === "project"
      ? projectInstructionsPath(root, config, name)
      : roleInstructionsPath(root, config, name);
  if (oldName === null || to === null) {
    return null;
  }
  const from = join(dirname(to), `${oldName}.md`);
  if (!exists(from) || (resumed && exists(to))) {
    return null;
  }
  if (exists(to)) {
    throw new ReasonedStoreError(
      "instructions-conflict",
      reasonLine(`${to} exists: move what it needs from ${from} there and delete that one first`),
    );
  }
  const shared = Object.entries(config.projects).some(
    ([id, { roles }]) =>
      projectInstructionsPath(root, config, id) === from ||
      roles.some((address) => roleInstructionsPath(root, config, address) === from),
  );
  return { action: shared ? "copy" : "move", from, to };
}

/** Write each rewritten work file, keeping its mode. */
export function writeOwnerEdits(edits: ReturnType<typeof renamedOwners>): void {
  for (const { path, text } of edits) {
    writeDurable(path, text, { mode: lstatSync(path).mode & 0o777 });
  }
}

/** Record the rename in the journal once; a repeated rename finds it recorded. */
function recordRename(store: Store, actor: Actor, step: RenameStep): void {
  const earlier = store.renameSteps();
  if (renameRecorded(earlier, step)) {
    return;
  }
  const sessions = step.sessions ?? [];
  store.append({
    actor,
    key: renameEventKey(step, earlier),
    kind: RENAME_KIND,
    payload: {
      from: step.from,
      kind: step.kind,
      ...(sessions.length === 0
        ? {}
        : { sessions: sessions.map(({ from, to }) => ({ from, to })) }),
      to: step.to,
    },
  });
}

/**
 * Only the operator or a session of the project that has the role may rename, for a project and a
 * role alike: a session of the project under its former or its new name.
 */
export function authorize(
  context: StoreServiceContext,
  registry: Registry | undefined,
  project: string,
  roles: readonly string[],
  command?: string,
): Actor {
  const actor = callerIn(registry, context.env);
  const projects = new Set(roles.map((key) => parseAddress(key).project));
  authorizeCaller(
    actor,
    (address) => projects.has(parseAddress(address).project),
    project,
    command,
  );
  return actor;
}

export interface RenameOutput {
  readonly schema: 2;
  readonly kind: "project" | "role";
  readonly from: string;
  readonly to: string;
  readonly roles: readonly { readonly from: string; readonly to: string }[];
  /** The short name of the project when it was made anew, else null. */
  readonly short: { readonly from: string; readonly to: string } | null;
  /** The sessions renamed with their role's base. */
  readonly sessions: readonly SessionMove[];
  readonly config: string;
  /** The registry revision after the rename, or null without a registry. */
  readonly registry: { readonly revision: number } | null;
  /** The absolute paths of the work files whose `role` the rename rewrote. */
  readonly workFiles: readonly string[];
  readonly instructions: InstructionsMove | null;
  /** The changed files that Git tracks. */
  readonly commit: readonly string[];
  readonly next: readonly string[];
  /** What did not follow the new name in Pi Roam. */
  readonly warnings: readonly LaunchProblem[];
  readonly resumed: boolean;
}

function removeWakeFiles(layout: Layout, sessions: readonly SessionMove[]): void {
  for (const { from: name } of sessions) {
    for (const path of sessionWakeFiles(layout, name)) {
      rmSync(path, { force: true });
    }
  }
}

function instructionPaths(move: InstructionsMove | null): string[] {
  if (move === null) {
    return [];
  }
  return move.action === "copy" ? [move.to] : [move.from, move.to];
}

/** Apply a change of names under the journal writer and registry locks. */
export async function renameNames(
  context: StoreServiceContext,
  change: NameChange,
): Promise<RenameOutput> {
  const { layout } = context;
  const configBytes = readFileSync(layout.configFile);
  let recorded: { readonly actor: Actor; readonly step: RenameStep } | undefined;
  const output = await withStore(context, async (store) => {
    refusePendingMove(layout, store);
    const planned = change.plan(store);
    const { from, to } = planned;
    // A resumed rename reads a registry that may still hold the former keys.
    const registry = planned.resumed
      ? writtenRegistry(layout)
      : existsSync(layout.registryFile)
        ? readRegistry(context)
        : undefined;
    const actor =
      change.caller?.(registry) ??
      authorize(
        context,
        registry,
        planned.project,
        planned.roles.flatMap((move) => [move.from, move.to]),
        change.command,
      );
    refuseOneOffs(registry, planned.project);
    const sessions = sessionMoves(layout.config, registry, planned);
    await checkSessions(context, registry, planned, sessions);
    const step = { ...planned, sessions };
    recorded = { actor, step };
    return store.transaction(() => {
      // A work file names the role without its project, so a rename of a project changes none.
      const [oldRole, newRole] = [splitAddress(from).role, splitAddress(to).role];
      const edits =
        oldRole === null
          ? []
          : renamedOwners(
              resolve(layout.root, layout.config.projects[step.project]!.path),
              [oldRole, ...(change.dropped ?? [])],
              newRole,
            );
      const apply = (raw: Record<string, unknown>, lock: LockHandle) => {
        if (step.kind === "project" && !step.resumed) {
          refuseTakenProjects([to], [layout.root], "choose another name");
        }
        const next = step.resumed ? undefined : change.config(raw, step);
        const config = next === undefined ? layout.config : validateConfig(next, layout.configFile);
        const instructions = instructionsMove(layout, config, step);
        if (next !== undefined) {
          writeConfig(layout, next);
        }
        const written = renameRegistry(
          context.clock,
          { ...layout, config },
          step.resumed ? undefined : registry?.revision,
          {
            address: (name) => renamedKey(step, name),
            session: (name) => sessions.find((move) => move.from === name)?.to ?? name,
          },
          { held: lock },
        );
        writeOwnerEdits(edits);
        if (instructions !== null) {
          const place = instructions.action === "copy" ? copyFileSync : renameSync;
          place(instructions.from, instructions.to);
        }
        change.applied?.();
        removeWakeFiles(layout, sessions);
        const workFiles = edits.map(({ path }) => path);
        const shortOf = ({ projects }: WorkspaceConfig, id: string) => projects[id]!.short;
        const short =
          step.kind === "project" && !step.resumed
            ? { from: shortOf(layout.config, from), to: shortOf(config, to) }
            : null;
        const configPath = resolve(layout.configFile);
        return {
          commit: [configPath, ...workFiles, ...instructionPaths(instructions)],
          config: configPath,
          from,
          instructions,
          kind: step.kind,
          next: [],
          registry: written === undefined ? null : { revision: written.revision },
          resumed: step.resumed,
          roles: step.roles,
          schema: 2 as const,
          sessions,
          // A short name that is the ID is none of its own.
          short:
            short === null || short.from === short.to || (short.from === from && short.to === to)
              ? null
              : short,
          to,
          warnings: [],
          workFiles,
        };
      };
      return withUnchangedConfig(layout, configBytes, (raw, lock) =>
        withProjectNames(() => apply(raw, lock)),
      );
    });
  });
  // The journal records the rename once the files name TO, from a store that reads them; a rerun
  // finishes an interrupted rename.
  await withStore({ ...context, layout: loadLayout(layout.root) }, (store) =>
    store.transaction(() => recordRename(store, recorded!.actor, recorded!.step)),
  );
  return output;
}

function renameIdentity(context: StoreServiceContext, from: string, to: string) {
  return renameNames(context, {
    config: renamedConfig,
    plan: (store) => plan(context.layout.config, store, from, to),
  });
}

/**
 * Rename a project. The one at the root names the workspace, so its Pi Roam project gets the name too, and a
 * plain `session start` moves the windows to the tmux sessions with it.
 */
export async function renameProject(
  context: StoreServiceContext,
  from: string,
  to: string,
  ports: SystemPorts = {},
): Promise<RenameOutput> {
  const output = await renameIdentity(context, from, to);
  const layout = loadLayout(context.layout.root);
  const { projects } = layout.config;
  if (rootProject(projects) !== to) {
    return output;
  }
  const root = realpathSync(layout.root);
  return {
    ...output,
    next:
      Object.keys(projects).length > 1 && (writtenRegistry(layout)?.sessions.length ?? 0) > 0
        ? [command(lastingEntry(root, context.entry), root, "session start")]
        : [],
    warnings: followInPiRoam(ports, layout, root),
  };
}

export const projectRename: Handler = storeVerb(
  "project rename",
  {},
  (context, _values, [from, to]) => {
    if (from!.includes("/") || to!.includes("/")) {
      throw new Usage(
        "project rename takes project IDs; rename a role with role rename PROJECT/OLD PROJECT/NEW",
      );
    }
    return renameProject(context, from!, to!);
  },
  renameText,
  ["PROJECT", "NEW"],
);

export const roleRename: Handler = storeVerb(
  "role rename",
  {},
  (context, _values, [from, to]) => {
    if (!from!.includes("/") || !to!.includes("/")) {
      throw new Usage(
        "role rename takes PROJECT/OLD PROJECT/NEW; rename a project with project rename",
      );
    }
    return renameIdentity(context, from!, to!);
  },
  renameText,
  ["PROJECT/OLD", "PROJECT/NEW"],
);
