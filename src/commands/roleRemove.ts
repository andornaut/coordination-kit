// `role remove PROJECT/ROLE`: remove a role from a project with several. It takes the steps of
// `project remove`: the wake files and registry entries of the role's sessions, the `role` of its
// work files, which then belong to the default role, and the role in coordination-kit.json. When one
// role remains, that role becomes the only one of the project, addressed as PROJECT, through the
// rename that `role add` applies the other way: its sessions keep their names and may run. A
// `role.removed` event names that role first, so a rerun finishes an interrupted removal. Store
// history and instructions files stay. The operator or a session of the project at `.` may remove.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { withVibeMarkers } from "../adapters/vibe/session.ts";
import { parseAddress, splitAddress, unknownAddress } from "../core/address.ts";
import type { Handler } from "../core/cli/io.ts";
import { roleInstructions } from "../core/configuration/instructions.ts";
import { type ProjectEntry, validateConfig } from "../core/configuration/layout.ts";
import type { Registry } from "../registry/schema.ts";
import { writtenRegistry } from "../registry/store.ts";
import { refuseOpenTasks, refuseTaskName } from "../store/addresses.ts";
import { type StoreServiceContext, withStore } from "../store/context.ts";
import type { Store } from "../store/db.ts";
import { renameRecorded } from "../store/renames.ts";
import { callerIn, rootCaller } from "../store/sessions/identity.ts";
import {
  type Actor,
  projectUnknown,
  ReasonedStoreError,
  reasonLine,
  StoreError,
} from "../store/types.ts";
import { renamedOwners } from "../workfiles/owner.ts";
import { Usage } from "./args.ts";
import { withSettings, withUnchangedConfig, writeConfig } from "./configEdit.ts";
import { type Entry, leftOpen, removeSessions } from "./remove.ts";
import { renameNames, writeOwnerEdits } from "./rename.ts";
import { roleRemoveText } from "./sessionText.ts";
import { storeVerb } from "./store/context.ts";

const REMOVED_KIND = "role.removed";

export interface RoleRemoveOutput {
  readonly schema: 2;
  /** The address removed. */
  readonly address: string;
  /** The former and current address of the one role that remains, or null when several do. */
  readonly renamed: { readonly from: string; readonly to: string } | null;
  readonly config: string;
  /** The registry revision after it, or null without a registry. */
  readonly registry: { readonly revision: number } | null;
  /** The wake files removed. */
  readonly removed: readonly string[];
  /** The questions and messages the role leaves open, and the command that settles each. */
  readonly open: readonly Entry[];
  /** The instructions files that stay and that no role reads any more. */
  readonly instructions: readonly string[];
  /** The work files that lost their `role`. */
  readonly workFiles: readonly string[];
  /** The changed files that Git tracks. */
  readonly commit: readonly string[];
  readonly resumed: boolean;
}

const onlyRoleStep = (project: string, from: string) => ({
  from,
  kind: "role" as const,
  to: project,
});

/**
 * The role that an interrupted removal of `address` leaves as the only one of `project`, whose
 * rename the journal does not have yet.
 */
function interrupted(store: Store, project: string, address: string): string | undefined {
  const remaining = store
    .events({ kinds: [REMOVED_KIND] })
    .findLast(({ payload }) => payload.address === address)?.payload.remaining;
  return typeof remaining === "string" &&
    !renameRecorded(store.renameSteps(), onlyRoleStep(project, remaining))
    ? remaining
    : undefined;
}

/** Name `remaining` in the journal before the configuration and the registry lose its name. */
function recordRemoval(store: Store, actor: Actor, address: string, remaining: string): void {
  const count = store.events({ kinds: [REMOVED_KIND] }).length;
  store.append({
    actor,
    key: `${REMOVED_KIND}:${address}:${count + 1}`,
    kind: REMOVED_KIND,
    payload: { address, remaining },
  });
}

interface RoleRemoveState {
  readonly actor: Actor;
  readonly base: Pick<RoleRemoveOutput, "address" | "config" | "open" | "schema">;
  readonly caller: (current: Registry | undefined) => Actor;
  readonly configBytes: Buffer;
  readonly entry: ProjectEntry;
  readonly kept: (...roles: string[]) => readonly string[];
  readonly leaves: (address: string) => boolean;
  readonly pending: string | undefined;
  readonly project: string;
  readonly registry: Registry | undefined;
  readonly rest: readonly string[];
  readonly role: string;
  readonly sessions: Registry["sessions"];
}

/** Remove `address` while several roles remain. */
function removeMultipleRoles(
  context: StoreServiceContext,
  {
    base,
    configBytes,
    entry,
    kept,
    leaves,
    project,
    registry,
    rest,
    role,
    sessions,
  }: RoleRemoveState,
): RoleRemoveOutput {
  const { layout } = context;
  const { address, config } = base;
  const written = withUnchangedConfig(layout, configBytes, (raw, lock) => {
    const next = withSettings(raw, project, {
      roles: rest.map((each) => splitAddress(each).role!),
    });
    validateConfig(next, layout.configFile);
    const edits = renamedOwners(resolve(layout.root, entry.path), [role], null);
    const done = removeSessions(context, registry, sessions, leaves, lock);
    writeOwnerEdits(edits);
    writeConfig(layout, next);
    return { ...done, workFiles: edits.map(({ path }) => path) };
  });
  return {
    ...base,
    commit: [config, ...written.workFiles],
    instructions: kept(address),
    registry: written.registry === undefined ? null : { revision: written.registry.revision },
    removed: written.removed,
    renamed: null,
    resumed: false,
    workFiles: written.workFiles,
  };
}

/** Collapse the project to its remaining only role. */
async function collapseRole(
  context: StoreServiceContext,
  {
    actor,
    base,
    caller,
    configBytes,
    kept,
    leaves,
    pending,
    project,
    registry,
    rest,
    role,
    sessions,
  }: RoleRemoveState,
): Promise<RoleRemoveOutput> {
  const { layout } = context;
  const { address } = base;
  const resumed = pending !== undefined;
  const remaining = pending ?? rest[0]!;
  const step = onlyRoleStep(project, remaining);
  // A resumed removal finds the sessions of the role gone: they go before the configuration.
  const removed = resumed
    ? []
    : withUnchangedConfig(layout, configBytes, (_raw, lock) =>
        removeSessions(context, registry, sessions, leaves, lock),
      ).removed;
  // The marker lock comes first, as in the hooks, which join under it.
  const output = await withVibeMarkers(layout, (renameMarkers) =>
    renameNames(context, {
      applied() {
        renameMarkers(remaining, project);
      },
      caller,
      config: (raw) => withSettings(raw, project, { defaultRole: undefined, roles: undefined }),
      dropped: [role],
      plan(store) {
        if (!resumed) {
          if (writtenRegistry(layout)?.sessions.some((session) => leaves(session.address))) {
            throw new StoreError("registry-conflict");
          }
          recordRemoval(store, actor, address, remaining);
        }
        return { ...step, keepSessions: true, project, resumed, roles: [step] };
      },
    }),
  );
  return {
    ...base,
    commit: output.commit,
    instructions: kept(address, remaining),
    registry: output.registry,
    removed,
    renamed: { from: remaining, to: project },
    resumed,
    workFiles: output.workFiles,
  };
}

/** Apply `role remove PROJECT/ROLE`. */
async function removeRole(
  context: StoreServiceContext,
  address: string,
): Promise<RoleRemoveOutput> {
  const { layout } = context;
  refuseTaskName(address);
  const { project, role } = parseAddress(address);
  if (!Object.hasOwn(layout.config.projects, project)) {
    throw projectUnknown(project);
  }
  const entry = layout.config.projects[project]!;
  if (role === null) {
    if (entry.roles.length > 1) {
      throw new Usage("role remove takes PROJECT/ROLE");
    }
    throw new ReasonedStoreError(
      "only-role",
      reasonLine(`${project} has no other role; project remove ${project} removes the project`),
    );
  }
  const single = entry.roles.length === 1;
  const pending = single
    ? await withStore(context, (store) => interrupted(store, project, address), {
        existingOnly: true,
      })
    : undefined;
  if (pending === undefined && !entry.roles.includes(address)) {
    throw new ReasonedStoreError(
      "address-unknown",
      reasonLine(unknownAddress(address, entry.roles)),
    );
  }
  const rest = entry.roles.filter((each) => each !== address);
  if (rest.length > 1 && entry.defaultRole === address) {
    throw new ReasonedStoreError(
      "default-role",
      reasonLine(
        `${address} is the default role; ` +
          `set defaultRole of ${project} in coordination-kit.json to another role first`,
      ),
    );
  }
  const configBytes = readFileSync(layout.configFile);
  const registry = writtenRegistry(layout);
  const caller = (current: Registry | undefined) => {
    const actor = callerIn(current, context.env, layout);
    rootCaller(layout, actor);
    return actor;
  };
  const actor = caller(registry);
  refuseOpenTasks(registry, project);
  const leaves = (each: string) => each === address;
  const sessions = (registry?.sessions ?? []).filter((session) => leaves(session.address));
  const open = await leftOpen(context, { project: null, roles: [address], sessions }, { address });
  const config = resolve(layout.configFile);
  const kept = (...roles: string[]) =>
    roles.flatMap((each) => roleInstructions(layout.root, layout.config, each) ?? []);
  const base = { address, config, open, schema: 2 as const };
  const state: RoleRemoveState = {
    actor,
    base,
    caller,
    configBytes,
    entry,
    kept,
    leaves,
    pending,
    project,
    registry,
    rest,
    role,
    sessions,
  };
  if (rest.length > 1) {
    return removeMultipleRoles(context, state);
  }
  return collapseRole(context, state);
}

export const roleRemove: Handler = storeVerb(
  "role remove",
  {},
  (context, _values, [address]) => removeRole(context, address!),
  roleRemoveText,
  ["PROJECT/ROLE"],
);
