// `app retire APP`: remove an app from this root. It removes the wake files and registry entries of
// its sessions, then the app from coordination-kit.json, so an interrupted run leaves a valid state
// that a rerun finishes. It refuses while a session of the app runs or its state is unknown, and
// while work of the app is started, which `work close` settles only for a configured app. It prints
// the holds, questions and messages the app leaves open with the command that settles each. Store
// history stays; work files, instructions and the checkout are unchanged. The operator or a session
// of the app at `.` may retire.
import { readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";

import { sessionWakeFiles } from "../adapters/shared/wakeFile.ts";
import { parseAddress } from "../core/address.ts";
import type { Handler } from "../core/cli/io.ts";
import { validateConfig } from "../core/configuration/config.ts";
import { appCrewKeys, rootApp } from "../core/configuration/layout.ts";
import { appKey, retireRegistry, writtenRegistry } from "../registry/store.ts";
import { type StoreServiceContext, withStore } from "../store/context.ts";
import type { Store } from "../store/db.ts";
import { holdsCrew, listHolds, listQuestions } from "../store/decisions/questions.ts";
import { messageRows } from "../store/messages/messages.ts";
import { OPEN_MESSAGE_STATES } from "../store/messages/states.ts";
import { callerIn, rootCaller } from "../store/sessions/identity.ts";
import { sessionStates } from "../store/sessions/running.ts";
import { DetailedStoreError, reasonLine, StoreError } from "../store/types.ts";
import { Usage } from "./args.ts";
import { exists, withUnchangedConfig, writeConfig } from "./configEdit.ts";
import { storeVerb } from "./store/context.ts";

export const RETIRE_OPTIONS = {} as const;

/** One thing of the app, and the command that settles it. */
interface Entry {
  readonly kind: string;
  readonly id: string;
  readonly settle: string;
}

/**
 * What the app has open in the store: holds, pending questions, open messages, started work.
 * `configured` names the apps whose work `work close` can settle.
 */
function openItems(
  store: Store,
  app: string,
  crews: readonly string[],
  configured: (app: string) => boolean,
): Entry[] {
  const open: Entry[] = [];
  for (const hold of listHolds(store, { states: ["active"] })) {
    if (
      (hold.crew !== null && crews.includes(hold.crew)) ||
      crews.some((crew) => holdsCrew({ crew: hold.crew, scope: hold.scope }, crew)) ||
      hold.scope === `app:${app}` ||
      hold.scope.startsWith(`work:${app}:`)
    ) {
      open.push({ id: hold.id, kind: "hold", settle: `hold release ${hold.id}` });
    }
  }
  for (const { id } of listQuestions(store, { crews, states: ["pending"] })) {
    open.push({ id, kind: "question", settle: `question answer ${id}, or question cancel ${id}` });
  }
  for (const crew of crews) {
    for (const row of messageRows(store, crew, OPEN_MESSAGE_STATES)) {
      open.push({ id: row.id as string, kind: "message", settle: `msg close ${row.id as string}` });
    }
  }
  for (const row of store.index.rows("work")) {
    const repository = row.repository as string;
    const ref = `${repository}:${row.id as string}`;
    if (
      row.started_at != null &&
      row.finished_at == null &&
      (repository === app || crews.includes(row.owner as string))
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

export interface RetireOutput {
  readonly schema: 1;
  readonly app: string;
  /** The crew keys the retirement removed. */
  readonly crews: readonly string[];
  readonly config: string;
  /** The registry revision after the retirement, or null without a registry. */
  readonly registry: { readonly revision: number } | null;
  /** The wake files removed. */
  readonly removed: readonly string[];
  /** The holds, questions and messages the app leaves open, and the command that settles each. */
  readonly open: readonly Entry[];
}

/** Apply `app retire APP` under the registry lock. */
export async function retireApp(context: StoreServiceContext, app: string): Promise<RetireOutput> {
  const { layout } = context;
  if (parseAddress(app).crew !== null) {
    throw new Usage("retire takes an app, not APP/CREW");
  }
  const configBytes = readFileSync(layout.configFile);
  const registry = writtenRegistry(layout);
  const sessions = (registry?.sessions ?? []).filter(({ crew }) => appKey(app, crew));
  const configured = Object.hasOwn(layout.config.apps, app);
  if (configured && rootApp(layout) === app) {
    throw new StoreError("retire-root-app");
  }
  // An app removed from the configuration by hand still retires the sessions the registry holds.
  if (!configured && sessions.length === 0) {
    throw new StoreError("retire-unknown");
  }
  rootCaller(layout, callerIn(registry, context.env, layout));
  const crews = configured
    ? appCrewKeys(layout.config, app)
    : [...new Set(sessions.map(({ crew }) => crew))].sort();
  const states = await sessionStates(context, sessions);
  const found = await withStore(
    context,
    (store) => openItems(store, app, crews, (id) => Object.hasOwn(layout.config.apps, id)),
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
      "retire-blocked",
      reasonLine(blockers.map(({ id, kind }) => `${kind} ${id}`).join("; ")),
      { app, blockers: blockers.map(({ id, kind, settle }) => ({ id, kind, settle })) },
    );
  }
  const written = withUnchangedConfig(layout, configBytes, (raw, lock) => {
    const removed = sessions.flatMap(({ name }) => sessionWakeFiles(layout, name)).filter(exists);
    for (const path of removed) {
      rmSync(path, { force: true });
    }
    const revised = retireRegistry(context.clock, layout, registry?.revision, app, { held: lock });
    if (configured) {
      const apps = raw.apps as Record<string, unknown>;
      const next = {
        ...raw,
        apps: Object.fromEntries(Object.entries(apps).filter(([id]) => id !== app)),
      };
      validateConfig(next, layout.configFile);
      writeConfig(layout, next);
    }
    return { registry: revised, removed };
  });
  return {
    app,
    config: resolve(layout.configFile),
    crews,
    open,
    registry: written.registry === undefined ? null : { revision: written.registry.revision },
    removed: written.removed,
    schema: 1,
  };
}

/** `app retire APP`. */
export const appRetire: Handler = storeVerb(
  "app retire",
  RETIRE_OPTIONS,
  (context, _values, [app]) => retireApp(context, app!),
  1,
);
