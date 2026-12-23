// `crew add APP/NEW`: add a crew to a configured app. An app with several crews gets NEW in its
// `crews`. An app with one crew gets `crews` of `main` and NEW with `main` as its default: its only
// crew becomes `APP/main` through the rename `crew rename` applies, except that its sessions keep
// their names and may run, and the markers of its Vibe sessions follow. The work files of that app
// without a `crew` get `crew: APP/main`. The operator or a session of the app may add, and a rerun
// finishes an interrupted add while a session or a store record is still under `APP`.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { withMistralMarkers } from "../adapters/mistral/session.ts";
import { parseAddress, splitCrewKey } from "../core/address.ts";
import type { Handler } from "../core/cli/io.ts";
import { validateConfig } from "../core/configuration/config.ts";
import { writtenRegistry } from "../registry/store.ts";
import { registry as readRegistry, type StoreServiceContext, withStore } from "../store/context.ts";
import { ownsProjectionRows, renameEventKey } from "../store/renames.ts";
import { ReasonedStoreError } from "../store/types.ts";
import { readWorkFiles } from "../workfiles/files.ts";
import { Usage } from "./args.ts";
import { withUnchangedConfig, writeConfig } from "./configEdit.ts";
import { crewAddText } from "./crewText.ts";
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
  readonly resumed: boolean;
}

/** The raw configuration with `crews`, and `defaultCrew` when given, set for `app`. */
function withCrews(
  raw: Record<string, unknown>,
  app: string,
  crews: readonly string[],
  defaultCrew?: string,
): Record<string, unknown> {
  const apps = raw.apps as Record<string, Record<string, unknown>>;
  const entry = { ...apps[app], crews, ...(defaultCrew === undefined ? {} : { defaultCrew }) };
  return { ...raw, apps: { ...apps, [app]: entry } };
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
export async function addCrew(
  context: StoreServiceContext,
  address: string,
): Promise<CrewAddOutput> {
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
  if (entry.crews.length > 1 && !entry.crews.includes(key)) {
    const configBytes = readFileSync(layout.configFile);
    return withStore(context, (store) => {
      const registry = existsSync(layout.registryFile) ? readRegistry(context) : undefined;
      authorize(context, registry, app, [app], "crew add");
      return store.transaction(() =>
        withUnchangedConfig(layout, configBytes, (raw) => {
          const names = entry.crews.map((each) => splitCrewKey(each).crew!);
          const next = withCrews(raw, app, [...names, crew]);
          validateConfig(next, layout.configFile);
          writeConfig(layout, next);
          return {
            config,
            crew: key,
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
  const step = { from: app, kind: "crew" as const, to: main };
  // The marker lock comes first, as in the hooks, which join under it.
  const output = await withMistralMarkers(layout, (renameMarkers) =>
    renameNames(context, {
      applied: () => renameMarkers(app, main),
      command: "crew add",
      config: (raw) => withCrews(raw, app, [MAIN, crew], MAIN),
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
    registry: output.registry,
    renamed: { from: app, to: main },
    resumed,
    schema: 1,
    workFiles: output.workFiles,
  };
}

/** `crew add APP/NEW`. */
export const crewAdd: Handler = storeVerb(
  "crew add",
  {},
  (context, _values, [address]) => addCrew(context, address!),
  crewAddText,
  ["APP/NEW"],
);
