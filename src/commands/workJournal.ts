// `work sync [APP]`: the app's work journal, shared on its journal branch of the app's checkout.
// APP defaults to the app holding the working directory, else the only app.
import { readRegistry, RegistryMissing } from "../registry/store.ts";
import { ReasonedStoreError, StoreError } from "../store/types.ts";
import { type App, appAt, appNamed, ITEM_ID } from "../work/apps.ts";
import type { WorkContext } from "../work/context.ts";
import { syncApp, syncProblems } from "../work/journalSync.ts";
import type { Resolution } from "../work/sync.ts";
import { Usage, type Values, verbFamily } from "./args.ts";
import { WORK_SYNC_OPTIONS, workContext } from "./work.ts";

const journal = verbFamily((io, root) => {
  const context = workContext(io, root);
  try {
    readRegistry(context.layout);
  } catch (error) {
    if (error instanceof RegistryMissing) {
      throw new ReasonedStoreError("registry-missing", "run init in this checkout first");
    }
    throw error;
  }
  return context;
});

function selectApp(context: WorkContext, name: string | undefined): App {
  const app =
    name === undefined
      ? (appAt(context.git, context.apps, context.cwd) ??
        (context.apps.length === 1 ? context.apps[0] : undefined))
      : appNamed(context.apps, name);
  if (app === undefined) {
    throw new StoreError("work-app-required");
  }
  return app;
}

/** `--resolve ID=local|published`, repeatable: how to settle each conflicting item. */
function resolutions(values: Values): Map<string, Resolution> {
  const resolve = new Map<string, Resolution>();
  for (const value of (values.resolve as string[] | undefined) ?? []) {
    const match = /^([^=]+)=(local|published)$/.exec(value);
    if (match === null || !ITEM_ID.test(match[1]!)) {
      throw new Usage("--resolve takes ID=local or ID=published", "option-value");
    }
    if (resolve.has(match[1]!)) {
      throw new Usage("--resolve names an item more than once", {
        kind: "repeated",
        name: "resolve",
      });
    }
    resolve.set(match[1]!, match[2] as Resolution);
  }
  return resolve;
}

export const workSync = journal(
  "work sync",
  WORK_SYNC_OPTIONS,
  (context, values, [name]) => syncApp(context, selectApp(context, name), resolutions(values)),
  "optional",
  (result) => (syncProblems(result) ? "problems" : undefined),
);
