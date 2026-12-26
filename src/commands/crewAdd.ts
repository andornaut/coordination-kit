// `crew add APP/NEW`: add a crew to a configured app. An app with several crews gets NEW in its
// `crews`. An app with one crew gets `crews` of `main` and NEW with `main` as its default: its only
// crew becomes `APP/main` through the rename `crew rename` applies, except that its sessions keep
// their names and may run, and the markers of its Vibe sessions follow. The work files of that app
// without a `crew` get `crew: APP/main`. The operator or a session of the app may add, and a rerun
// finishes an interrupted add while a session or a store record is still under `APP`. The new crew,
// and the only one that becomes `APP/main`, get placeholder instructions where they have none.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { withVibeMarkers } from "../adapters/vibe/session.ts";
import { parseAddress, splitCrewKey } from "../core/address.ts";
import type { Handler } from "../core/cli/io.ts";
import { validateConfig } from "../core/configuration/config.ts";
import { appInstructions } from "../core/configuration/instructions.ts";
import type { Layout } from "../core/configuration/layout.ts";
import { writtenRegistry } from "../registry/store.ts";
import { registry as readRegistry, type StoreServiceContext, withStore } from "../store/context.ts";
import { ownsProjectionRows, renameEventKey } from "../store/renames.ts";
import { ReasonedStoreError } from "../store/types.ts";
import { readWorkFiles } from "../workfiles/files.ts";
import { Usage } from "./args.ts";
import { withUnchangedConfig, writeConfig } from "./configEdit.ts";
import { crewAddText } from "./crewText.ts";
import { checkoutInstructionsRoot } from "./project/apps.ts";
import type { File } from "./project/initText.ts";
import { crewInstructionsPlan, writeCrewInstructions } from "./project/scaffold.ts";
import { authorize, renameNames, type RenameOutput } from "./rename.ts";
import { storeVerb } from "./store/context.ts";

/** The name the only crew of an app takes when the app gets a second crew. */
const MAIN = "main";

export interface CrewAddOutput {
  readonly schema: 1;
  /** The crew key added. */
  readonly crew: string;
  /** The former and current key of the app's only crew, or null for an app that had several. */
  readonly renamed: { readonly from: string; readonly to: string } | null;
  readonly config: string;
  /** The registry revision after the rename of the only crew, or null without one. */
  readonly registry: { readonly revision: number } | null;
  /** The work files whose `crew` the add wrote. */
  readonly workFiles: RenameOutput["workFiles"];
  /** The crew instructions that the add created. */
  readonly files: readonly File[];
  readonly resumed: boolean;
}

/** The raw configuration with `settings` set for `app`. */
function withSettings(
  raw: Record<string, unknown>,
  app: string,
  settings: Record<string, unknown>,
): Record<string, unknown> {
  const apps = raw.apps as Record<string, Record<string, unknown>>;
  return { ...raw, apps: { ...apps, [app]: { ...apps[app], ...settings } } };
}

/**
 * Plan the instructions of the declared `crews` of `app` in the configuration `next`, which refuses, and
 * return what creates the missing ones. A missing app directory gets none.
 */
function planInstructions(
  { root }: Layout,
  next: Record<string, unknown>,
  app: string,
  crews: readonly string[],
): { readonly files: readonly File[]; readonly write: () => void } {
  const config = validateConfig(next);
  const plan = existsSync(resolve(root, config.apps[app]!.path))
    ? crewInstructionsPlan(root, config, crews).filter(({ action }) => action === "create")
    : [];
  return {
    files: plan.map(({ action, path }) => ({ action, path })),
    write: () => writeCrewInstructions(plan),
  };
}

/** The work files under `root` without a `crew`, which the only crew `from` owned, naming `to`. */
function unnamedOwners(root: string, from: string, to: string) {
  return readWorkFiles(root).flatMap(({ frontMatter, path, text }) => {
    const lines = text.split("\n");
    const end = lines.indexOf("---", 1);
    if (frontMatter === null || end < 0 || Object.hasOwn(frontMatter.fields, "crew")) {
      return [];
    }
    lines.splice(end, 0, `crew: ${to}`);
    return [{ from, path: join(root, path), text: lines.join("\n"), to }];
  });
}

/** Apply `crew add APP/NEW`. */
async function addCrew(context: StoreServiceContext, address: string): Promise<CrewAddOutput> {
  const { layout } = context;
  const { app, crew } = parseAddress(address);
  if (crew === null) {
    throw new Usage("crew add takes APP/NEW");
  }
  if (!Object.hasOwn(layout.config.apps, app)) {
    throw new ReasonedStoreError("app-unknown", app);
  }
  const entry = layout.config.apps[app]!;
  const [key, main] = [`${app}/${crew}`, `${app}/${MAIN}`];
  const config = resolve(layout.configFile);
  const raw = JSON.parse(readFileSync(layout.configFile, "utf8")) as Record<string, unknown>;
  if (entry.crews.length > 1 && !entry.crews.includes(key)) {
    const configBytes = readFileSync(layout.configFile);
    const names = entry.crews.map((each) => splitCrewKey(each).crew!);
    const settings = { crews: [...names, crew] };
    const { files, write } = planInstructions(layout, withSettings(raw, app, settings), app, [key]);
    return withStore(context, (store) => {
      const registry = existsSync(layout.registryFile) ? readRegistry(context) : undefined;
      authorize(context, registry, app, [app], "crew add");
      return store.transaction(() =>
        withUnchangedConfig(layout, configBytes, (current) => {
          write();
          writeConfig(layout, withSettings(current, app, settings));
          return {
            config,
            crew: key,
            files,
            registry: null,
            renamed: null,
            resumed: false,
            schema: 1 as const,
            workFiles: [],
          };
        }),
      );
    });
  }
  // An interrupted add leaves the configuration naming both crews, the journal without the rename
  // of the only crew, and a session or a record of the store still under the app's own key.
  const resumed =
    entry.crews.length === 2 &&
    entry.crews[0] === main &&
    entry.crews[1] === key &&
    entry.defaultCrew === main;
  if (entry.crews.length > 1 && !resumed) {
    throw new ReasonedStoreError("crew-exists", key);
  }
  if (crew === MAIN) {
    throw new ReasonedStoreError(
      "crew-exists",
      `the only crew of ${app} becomes ${main}; choose another name`,
    );
  }
  // The crews of an app at `path` have their instructions there, unless the app's own are elsewhere.
  const settings = {
    crews: [MAIN, crew],
    defaultCrew: MAIN,
    ...(resumed || appInstructions(layout.root, layout.config, app) !== null
      ? {}
      : checkoutInstructionsRoot(layout.root, layout.config, entry)),
  };
  const next = withSettings(raw, app, settings);
  const { files, write } = planInstructions(layout, next, app, [main, key]);
  const step = { from: app, kind: "crew" as const, to: main };
  // The marker lock comes first, as in the hooks, which join under it.
  const output = await withVibeMarkers(layout, (renameMarkers) =>
    renameNames(context, {
      applied() {
        write();
        renameMarkers(app, main);
      },
      command: "crew add",
      config: (current) => withSettings(current, app, settings),
      plan(store) {
        if (
          resumed &&
          (store.event(renameEventKey(step)) !== undefined ||
            !(
              writtenRegistry(layout)?.sessions.some((session) => session.crew === app) === true ||
              ownsProjectionRows(store.index, "crew", app)
            ))
        ) {
          throw new ReasonedStoreError("crew-exists", key);
        }
        // History under a name stays its own, as for a rename.
        if (
          !resumed &&
          (store.renameSteps().some(({ from }) => from === main) ||
            ownsProjectionRows(store.index, "crew", main))
        ) {
          throw new ReasonedStoreError("name-taken", main);
        }
        return { ...step, app, crews: [step], keepSessions: true, resumed };
      },
      workFiles: () => unnamedOwners(resolve(layout.root, entry.path), app, main),
    }),
  );
  return {
    config,
    crew: key,
    files,
    registry: output.registry,
    renamed: { from: app, to: main },
    resumed,
    schema: 1,
    workFiles: output.workFiles,
  };
}

export const crewAdd: Handler = storeVerb(
  "crew add",
  {},
  (context, _values, [address]) => addCrew(context, address!),
  crewAddText,
  ["APP/NEW"],
);
