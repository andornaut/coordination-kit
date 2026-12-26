// `app add PATH...`: add the app of each checkout to this root. It writes the files of the new apps
// first and coordination-kit.json last, so a rerun finishes an interrupted add. The operator or a
// session of the app at `.` may add.
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

import { command } from "../../core/cli/command.ts";
import type { Handler } from "../../core/cli/io.ts";
import { textOf } from "../../core/cli/text.ts";
import { validateConfig, type WorkspaceConfig } from "../../core/configuration/config.ts";
import { writeDurable } from "../../core/files/durable.ts";
import { type GitRunner, systemGit } from "../../core/git.ts";
import { type Json, ValidationError } from "../../core/validate.ts";
import { writtenRegistry } from "../../registry/store.ts";
import type { StoreServiceContext } from "../../store/context.ts";
import { callerIn, rootCaller } from "../../store/sessions/identity.ts";
import { Usage, type Values } from "../args.ts";
import { withUnchangedConfig, writeConfig } from "../configEdit.ts";
import { storeVerb } from "../store/context.ts";
import { type AddedApp, optionProblem, planApps } from "./apps.ts";
import { INIT_OPTIONS } from "./init.ts";
import { type File, fileLine, nextLines } from "./initText.ts";
import { lastingEntry } from "./pin.ts";
import {
  appCheckout,
  applyInstructions,
  assertIgnored,
  crewInstructionsPlan,
  writeCrewInstructions,
} from "./scaffold.ts";
import { workspacePlans } from "./workspace.ts";

export const APP_ADD_OPTIONS = INIT_OPTIONS;

interface AppAddOutput {
  readonly schema: 1;
  readonly apps: readonly AddedApp[];
  readonly config: string;
  /** Whether the workspace had every app already, so that nothing changed. */
  readonly duplicate: boolean;
  /** What it did with each file outside the configuration that it wrote or that Git tracks. */
  readonly files: readonly File[];
  readonly next: readonly string[];
}

/** The configuration `next` as it reads, or the usage error of the option behind an issue. */
function validated(next: Json, app: string, values: Values): WorkspaceConfig {
  try {
    return validateConfig(next);
  } catch (error) {
    if (error instanceof ValidationError) {
      throw new Usage(error.issues.map((issue) => optionProblem(issue, app, values)).join("; "));
    }
    throw error;
  }
}

/** Plan the files of the apps `added` to the root `root`, which refuses, and return their writer. */
function planFiles(
  git: GitRunner,
  entry: string | undefined,
  { config, root }: { config: WorkspaceConfig; root: string },
  added: readonly AddedApp[],
): () => File[] {
  const work = added
    .map(({ path }) => join(path, "docs", "work"))
    .filter((path) => !existsSync(path));
  const crews = added.flatMap(({ app }) => config.apps[app]!.crews);
  const instructions = crewInstructionsPlan(root, config, crews);
  const { plans } = workspacePlans(git, entry, { config, root });
  return () => {
    for (const path of work) {
      mkdirSync(path, { recursive: true });
      writeDurable(join(path, ".gitkeep"), "", { mode: 0o644 });
    }
    writeCrewInstructions(instructions);
    for (const { plan } of plans) {
      applyInstructions(git, plan);
    }
    return [
      ...work.map((path) => ({ action: "create", path: join(path, ".gitkeep") })),
      ...[
        ...instructions,
        ...plans.flatMap(({ plan: { instructions: section, link } }) =>
          link === null ? [section] : [section, link],
        ),
      ]
        .filter(({ action }) => action !== "preserve")
        .map(({ action, path }) => ({ action, path })),
      ...plans.flatMap(({ plan: { localExclude } }) =>
        localExclude === null ? [] : [{ action: "update", path: localExclude }],
      ),
    ];
  };
}

/** Apply `app add PATH...`. */
function addApps(
  context: StoreServiceContext & { readonly cwd: string },
  values: Values,
  paths: readonly string[],
): AppAddOutput {
  const { cwd, env, layout } = context;
  const git = systemGit(env);
  const root = realpathSync(layout.root);
  rootCaller(layout, callerIn(writtenRegistry(layout), env, layout));
  const directories = [...new Set(paths.map((path) => appCheckout(git, resolve(cwd, path))))];
  if (directories.length > 1 && Object.keys(values).length > 0) {
    throw new Usage("--app, --crew, --name and --short need a single PATH");
  }
  assertIgnored(git, root, false);
  const before = readFileSync(layout.configFile);
  const raw = JSON.parse(before.toString("utf8")) as Json;
  const { apps, results } = planApps(root, { config: layout.config, raw }, directories, values);
  const added = results.filter(({ duplicate }) => !duplicate);
  const report = { apps: results, config: resolve(layout.configFile), schema: 1 as const };
  if (added.length === 0) {
    return { ...report, duplicate: true, files: [], next: [] };
  }
  const next = { ...raw, apps };
  const config = validated(next, added[0]!.app, values);
  const entry = lastingEntry(root, context.entry);
  const write = planFiles(git, entry, { config, root }, added);
  const files = withUnchangedConfig(layout, before, () => {
    const written = write();
    writeConfig(layout, next);
    return written;
  });
  const names = added.map(({ app }) => app).join(" ");
  return {
    ...report,
    duplicate: false,
    files,
    next: [
      command(entry, root, "check"),
      command(entry, root, `crew start ${names} --harness HARNESS`),
    ],
  };
}

const appAddText = ({ apps, config, duplicate: unchanged, files, next }: AppAddOutput): string =>
  textOf([
    ...apps.map(({ app, duplicate, path }) =>
      duplicate ? `App ${app}, ${path}, is in this workspace already` : `Added app ${app}, ${path}`,
    ),
    ...files.map(fileLine),
    ...(unchanged ? [] : [`Next: commit ${config}, then run:`, ...nextLines(next)]),
  ]);

export const appAdd: Handler = storeVerb("app add", APP_ADD_OPTIONS, addApps, appAddText, [
  "PATH...",
]);
