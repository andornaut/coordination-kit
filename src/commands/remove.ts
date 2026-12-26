// `project remove PROJECT`: remove a project from this root. It removes the wake files and registry
// entries of its sessions, then the project from coordination-kit.json, so an interrupted run
// leaves a valid state that a rerun finishes. It refuses while a session of the project runs or its
// state is unknown, and while work of the project is started, which `work close` settles only for a
// configured project. It prints the questions and messages the project leaves open with the command
// that settles each. The link of its checkout goes with the last project there. Store history
// stays; work files, instructions and the rest of the checkout are unchanged. The operator or a
// session of the project at `.` may remove.
import { readFileSync, realpathSync, rmSync } from "node:fs";
import { resolve } from "node:path";

import { sessionWakeFiles } from "../adapters/shared/wakeFile.ts";
import { parseAddress } from "../core/address.ts";
import type { Handler } from "../core/cli/io.ts";
import { validateConfig } from "../core/configuration/config.ts";
import { projectAddresses, rootProject } from "../core/configuration/layout.ts";
import { lastLink } from "../core/configuration/workspaceLink.ts";
import { systemGit } from "../core/git.ts";
import { projectKey, removeFromRegistry, writtenRegistry } from "../registry/store.ts";
import { journalRenames, type StoreServiceContext, withStore } from "../store/context.ts";
import type { Store } from "../store/db.ts";
import { listQuestions } from "../store/decisions/questions.ts";
import { messageRows } from "../store/messages/messages.ts";
import { OPEN_MESSAGE_STATES } from "../store/messages/states.ts";
import { refusePendingMove } from "../store/moves.ts";
import { callerIn, rootCaller } from "../store/sessions/identity.ts";
import { sessionStates } from "../store/sessions/running.ts";
import {
  DetailedStoreError,
  projectUnknown,
  ReasonedStoreError,
  reasonLine,
  StoreError,
} from "../store/types.ts";
import { readWorkRecords } from "../store/work-records/work.ts";
import { summarizedItems } from "../work/committed.ts";
import { listProjects } from "../work/projects.ts";
import { Usage } from "./args.ts";
import { exists, withoutProjects, withUnchangedConfig, writeConfig } from "./configEdit.ts";
import { removeText } from "./sessionText.ts";
import { storeVerb } from "./store/context.ts";

/** One thing of the project, and the command that settles it. */
interface Entry {
  readonly kind: string;
  readonly id: string;
  readonly settle: string;
}

/**
 * What the project has open in the store: pending questions, open messages, started work.
 * `configured` names the projects whose work `work close` can settle, and `summarized` the work
 * that is over because summaries cover it.
 */
function openItems(
  store: Store,
  project: string,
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
}

/** Apply `project remove PROJECT` under the registry lock. */
export async function removeProject(
  context: StoreServiceContext,
  project: string,
): Promise<RemoveOutput> {
  const { layout } = context;
  if (parseAddress(project).role !== null) {
    throw new Usage("project remove takes a project, not PROJECT/ROLE");
  }
  const configBytes = readFileSync(layout.configFile);
  const registry = writtenRegistry(layout);
  const sessions = (registry?.sessions ?? []).filter(({ address }) => projectKey(project, address));
  const configured = Object.hasOwn(layout.config.projects, project);
  if (configured && rootProject(layout) === project) {
    throw new StoreError("root-project-protected");
  }
  // A project removed from the configuration by hand still loses the sessions the registry holds.
  if (!configured && sessions.length === 0) {
    throw projectUnknown(project);
  }
  rootCaller(layout, callerIn(registry, context.env, layout));
  const roles = configured
    ? projectAddresses(layout.config, project)
    : [...new Set(sessions.map(({ address }) => address))].sort();
  const link = configured ? lastLink(realpathSync(layout.root), layout.config, project) : null;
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
  const open = found.filter(({ kind }) => kind !== "work");
  const blockers = sessions.flatMap(({ name }): Entry[] => {
    switch (states.get(name)) {
      case true:
        return [{ id: name, kind: "session", settle: `end the session ${name}` }];
      case null:
        return [
          {
            id: name,
            kind: "session-unknown",
            settle: "start the Codex app server at CODEX_CONTROL_SOCKET and run this again",
          },
        ];
      default:
        return [];
    }
  });
  blockers.push(...found.filter(({ kind }) => kind === "work"));
  if (blockers.length > 0) {
    throw new DetailedStoreError(
      "remove-blocked",
      reasonLine(blockers.map(({ id, kind }) => `${kind} ${id}`).join("; ")),
      { blockers: blockers.map(({ id, kind, settle }) => ({ id, kind, settle })), project },
    );
  }
  const written = withUnchangedConfig(layout, configBytes, (raw, lock) => {
    const removed = [
      ...sessions.flatMap(({ name }) => sessionWakeFiles(layout, name)).filter(exists),
      ...(link === null ? [] : [link]),
    ];
    for (const path of removed) {
      rmSync(path, { force: true });
    }
    const revised = removeFromRegistry(context.clock, layout, registry?.revision, project, {
      held: lock,
    });
    if (configured) {
      const next = withoutProjects(raw, [project]);
      validateConfig(next, layout.configFile);
      writeConfig(layout, next);
    }
    return { registry: revised, removed };
  });
  return {
    config: resolve(layout.configFile),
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
