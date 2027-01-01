// `project remove PROJECT`: remove a project from this root. It removes the wake files and registry
// entries of its sessions, then the project from coordination-kit.json, with its addresses in
// `launch.delivery.notify`, so an interrupted run leaves a valid state that a rerun finishes. It
// refuses while a session of the project runs or its state is unknown, and while work of the
// project is started, which `work close` settles only for a configured project. It prints the
// questions and messages the project leaves open with the command that settles each. The link of
// its checkout goes with the last project there. Store history stays; work files, instructions and
// the rest of the checkout are unchanged. The operator or a session of the coordinator may remove.
// `role remove` shares the checks and the removal of sessions.
import { readFileSync, realpathSync, rmSync } from "node:fs";
import { resolve } from "node:path";

import { sessionWakeFiles } from "../adapters/shared/wakeFile.ts";
import { parseAddress, sessionArgs, sessionLabel } from "../core/address.ts";
import { command } from "../core/cli/command.ts";
import type { Handler } from "../core/cli/io.ts";
import {
  coordinatorProject,
  projectAddresses,
  validateConfig,
} from "../core/configuration/layout.ts";
import { lastLink } from "../core/configuration/workspaceLink.ts";
import type { LockHandle } from "../core/files/lock.ts";
import { systemGit } from "../core/git.ts";
import type { Registry, SessionRecord } from "../registry/schema.ts";
import { projectKey, removeFromRegistry, writtenRegistry } from "../registry/store.ts";
import { refuseOneOffName } from "../store/addresses.ts";
import { journalRenames, type StoreServiceContext, withStore } from "../store/context.ts";
import type { Store } from "../store/db.ts";
import { listQuestions } from "../store/decisions/questions.ts";
import { messageRows } from "../store/messages/messages.ts";
import { OPEN_MESSAGE_STATES } from "../store/messages/states.ts";
import { refusePendingMove } from "../store/moves.ts";
import { callerIn, rootCaller } from "../store/sessions/identity.ts";
import { sessionStates } from "../store/sessions/running.ts";
import { DetailedStoreError, projectUnknown, reasonLine, StoreError } from "../store/types.ts";
import { readWorkRecords } from "../store/work-records/work.ts";
import { summarizedItems } from "../work/committed.ts";
import { listProjects } from "../work/projects.ts";
import { Usage } from "./args.ts";
import {
  exists,
  withNotify,
  withoutProjects,
  withUnchangedConfig,
  writeConfig,
} from "./configEdit.ts";
import { removeText } from "./sessionText.ts";
import { lastingEntry } from "./setup/pin.ts";
import { storeVerb } from "./store/context.ts";

/** One thing of the project or role, and the command that settles it. */
export interface Entry {
  readonly kind: string;
  readonly id: string;
  readonly settle: string;
}

/**
 * What the roles have open in the store: pending questions, open messages, started work, with all
 * work of `project` unless it is null.
 * `configured` names the projects whose work `work close` can settle, and `summarized` the work
 * that is over because summaries cover it.
 */
function openItems(
  store: Store,
  project: string | null,
  roles: readonly string[],
  configured: (project: string) => boolean,
  summarized: (project: string, id: string) => boolean,
): Entry[] {
  const open: Entry[] = [];
  for (const { id } of listQuestions(store, { roles, states: ["pending"] })) {
    open.push({ id, kind: "question", settle: `question answer ${id}, or question cancel ${id}` });
  }
  for (const address of roles) {
    for (const row of messageRows(store, address, OPEN_MESSAGE_STATES)) {
      open.push({ id: row.id as string, kind: "message", settle: `msg close ${row.id as string}` });
    }
  }
  for (const { finishedAt, id, owner, repository, startedAt } of readWorkRecords(store).values()) {
    const ref = `${repository}:${id}`;
    if (
      startedAt != null &&
      finishedAt == null &&
      (repository === project || (owner !== null && roles.includes(owner))) &&
      !summarized(repository, id)
    ) {
      const close = `work close ${ref}`;
      const settle = configured(repository)
        ? close
        : `add ${repository} to coordination-kit.json again, then ${close}`;
      open.push({ id: ref, kind: "work", settle });
    }
  }
  return open;
}

/** What goes: roles with their sessions, and `project` when it goes too. */
interface Leaving {
  readonly project: string | null;
  readonly roles: readonly string[];
  readonly sessions: readonly SessionRecord[];
}

/**
 * The questions and messages that `leaving` leaves open. While a session of it runs or may run, or
 * work of it is started, it refuses with `remove-blocked`, whose line adds `details`.
 */
export async function leftOpen(
  context: StoreServiceContext,
  { project, roles, sessions }: Leaving,
  details: Readonly<Record<string, string>>,
): Promise<Entry[]> {
  const { layout } = context;
  const states = await sessionStates(context, sessions);
  const git = systemGit(context.env);
  const projects = listProjects(git, layout, journalRenames(layout));
  const covers = summarizedItems(git);
  const summarized = (name: string, id: string) =>
    projects.some((entry) => entry.id === name && covers(entry, id));
  const found = await withStore(
    context,
    (store) => {
      refusePendingMove(layout, store);
      return openItems(
        store,
        project,
        roles,
        (id) => Object.hasOwn(layout.config.projects, id),
        summarized,
      );
    },
    { existingOnly: true },
  );
  const blockers = sessions.flatMap((session): Entry[] => {
    const id = sessionLabel(session);
    switch (states.get(session.name)) {
      case true:
        return [{ id, kind: "session", settle: `session stop ${sessionArgs(session)}` }];
      case null:
        return [
          {
            id,
            kind: "session-unknown",
            settle: "restore the session's running-state probe and run this again",
          },
        ];
      default:
        return [];
    }
  });
  blockers.push(...found.filter(({ kind }) => kind === "work"));
  if (blockers.length > 0) {
    const names = blockers.map(({ id, kind }) => `${kind} ${id}`).join("; ");
    throw new DetailedStoreError(
      "remove-blocked",
      reasonLine(`it has a session that runs or may run, or started work: ${names}`),
      { blockers: blockers.map(({ id, kind, settle }) => ({ id, kind, settle })), ...details },
    );
  }
  return found.filter(({ kind }) => kind !== "work");
}

/** Remove the wake files and then the registry entries of `sessions`, under the registry lock. */
export function removeSessions(
  context: StoreServiceContext,
  registry: Registry | undefined,
  sessions: readonly SessionRecord[],
  leaves: (address: string) => boolean,
  lock: LockHandle,
  links: readonly string[] = [],
): { readonly registry: Registry | undefined; readonly removed: readonly string[] } {
  const { layout } = context;
  const removed = [
    ...sessions.flatMap(({ name }) => sessionWakeFiles(layout, name)).filter(exists),
    ...links,
  ];
  for (const path of removed) {
    rmSync(path, { force: true });
  }
  const revised = removeFromRegistry(context.clock, layout, registry?.revision, leaves, {
    held: lock,
  });
  return { registry: revised, removed };
}

export interface RemoveOutput {
  readonly schema: 2;
  readonly project: string;
  /** The addresses the command removed. */
  readonly roles: readonly string[];
  readonly config: string;
  /** The registry revision after it, or null without a registry. */
  readonly registry: { readonly revision: number } | null;
  /** The wake files removed, and the link of the checkout. */
  readonly removed: readonly string[];
  /** The questions and messages the project leaves open, and the command that settles each. */
  readonly open: readonly Entry[];
  /** The command that moves the windows when the names of the tmux sessions changed. */
  readonly next: readonly string[];
}

/** Apply `project remove PROJECT` under the registry lock. */
export async function removeProject(
  context: StoreServiceContext,
  project: string,
): Promise<RemoveOutput> {
  const { layout } = context;
  refuseOneOffName(project);
  if (parseAddress(project).role !== null) {
    throw new Usage("project remove takes a project; remove a role with role remove PROJECT/ROLE");
  }
  const configBytes = readFileSync(layout.configFile);
  const registry = writtenRegistry(layout);
  const sessions = (registry?.sessions ?? []).filter(({ address }) => projectKey(project, address));
  const configured = Object.hasOwn(layout.config.projects, project);
  if (configured && coordinatorProject(layout) === project) {
    throw new StoreError("coordinator-protected");
  }
  // A project removed from the configuration by hand still loses the sessions the registry holds.
  if (!configured && sessions.length === 0) {
    throw projectUnknown(project);
  }
  rootCaller(layout, callerIn(registry, context.env));
  const roles = configured
    ? projectAddresses(layout.config, project)
    : [...new Set(sessions.map(({ address }) => address))].sort();
  const link = configured ? lastLink(realpathSync(layout.root), layout.config, project) : null;
  const open = await leftOpen(context, { project, roles, sessions }, { project });
  const written = withUnchangedConfig(layout, configBytes, (raw, lock) => {
    const done = removeSessions(
      context,
      registry,
      sessions,
      (address) => projectKey(project, address),
      lock,
      link === null ? [] : [link],
    );
    if (configured) {
      const next = withNotify(withoutProjects(raw, [project]), (address) =>
        projectKey(project, address) ? undefined : address,
      );
      validateConfig(next, layout.configFile);
      writeConfig(layout, next);
    }
    return done;
  });
  // Without a second project the tmux sessions lose the name of the workspace.
  const isLast = configured && Object.keys(layout.config.projects).length === 2;
  const root = realpathSync(layout.root);
  return {
    config: resolve(layout.configFile),
    next:
      isLast && (written.registry?.sessions.length ?? 0) > 0
        ? [command(lastingEntry(root, context.entry), root, "session start")]
        : [],
    open,
    project,
    registry: written.registry === undefined ? null : { revision: written.registry.revision },
    removed: written.removed,
    roles,
    schema: 2,
  };
}

export const projectRemove: Handler = storeVerb(
  "project remove",
  {},
  (context, _values, [project]) => removeProject(context, project!),
  removeText,
  ["PROJECT"],
);
