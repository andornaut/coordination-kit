// `init [PATH...]`: set up or refresh a root. Without a PATH the repository is the one app of a new
// root. Each PATH is the checkout of an app of a workspace, which starts sessions. Every refusal comes
// before the first write, and a repeat changes only what is missing.
import { lstatSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { command } from "../../core/cli/command.ts";
import { EXIT_OK, type Handler, type Io, print } from "../../core/cli/io.ts";
import { VERSION } from "../../core/cli/version.ts";
import {
  CONFIG_FILE_NAME,
  loadLayout,
  type ProjectSettings,
  projectSettings,
  readConfig,
  STATE_DIR_NAME,
  validateConfig,
} from "../../core/configuration/layout.ts";
import { writeJsonDurable } from "../../core/files/durable.ts";
import { type GitRunner, systemGit } from "../../core/git.ts";
import { ValidationError } from "../../core/validate.ts";
import { readRegistry } from "../../registry/store.ts";
import { ReasonedStoreError, StoreError } from "../../store/types.ts";
import { fail, parseOptions, text, Usage, type Values } from "../args.ts";
import { optionConflicts, optionProblem } from "./apps.ts";
import { initText } from "./initText.ts";
import { standaloneScope } from "./instructions.ts";
import { type InitPorts, npmInstall, pinning } from "./pin.ts";
import {
  applyInstructions,
  assertNoRegistry,
  assertStateIgnored,
  CONFIG_CHANGED,
  crewInstructionsPlan,
  ensureDirectory,
  instructionsPlan,
  primaryCheckout,
  regularFile,
  withInitLock,
  writeCrewInstructions,
} from "./scaffold.ts";
import { initApps, initWorkspace } from "./workspace.ts";

export const INIT_OPTIONS = {
  app: { type: "string" },
  crew: { multiple: true, type: "string" },
  name: { type: "string" },
  short: { type: "string" },
} as const;

function proposedConfig(values: Values, defaultApp: string, existing?: ProjectSettings) {
  const project = text(values, "app") ?? existing?.project.id ?? defaultApp;
  const name = text(values, "name");
  const short = text(values, "short");
  try {
    // Several crews name the first as the default crew `msg send --to APP` and `crew join APP` use,
    // and keep their instructions in the default instructions root `docs/crews`.
    const crews = values.crew as string[] | undefined;
    const app = {
      path: ".",
      ...(name === undefined ? {} : { name }),
      ...(short === undefined ? {} : { short }),
      ...(crews === undefined ? {} : { crews, defaultCrew: crews[0] }),
    };
    const source = {
      apps: { [project]: app },
      schema: 3,
    };
    const config = projectSettings({ config: validateConfig(source) })!;
    return { config, source, values };
  } catch (error) {
    if (error instanceof ValidationError) {
      throw new Usage(
        error.issues.map((issue) => optionProblem(issue, project, values)).join("; "),
      );
    }
    throw error;
  }
}

/** The existing configuration of a standalone root, or `workspace` for one of several apps. */
function existingConfig(path: string): ProjectSettings | "workspace" | undefined {
  if (!regularFile(path)) {
    return undefined;
  }
  return projectSettings({ config: readConfig(path) }) ?? "workspace";
}

function checkInit(
  config: ProjectSettings | undefined,
  { values }: ReturnType<typeof proposedConfig>,
): ProjectSettings | undefined {
  const id = config?.project.id;
  const conflicts = id === undefined ? [] : optionConflicts(id, config!.apps[id]!, values);
  if (conflicts.length > 0) {
    throw new ReasonedStoreError("init-config-conflict", conflicts.join("; "));
  }
  return config;
}

function scaffoldPlan(
  git: GitRunner,
  entry: string | undefined,
  repo: string,
  config: ProjectSettings,
) {
  const plan = instructionsPlan(git, entry, repo, standaloneScope(repo, config));
  const workDirectory = join(repo, "docs", "work");
  return {
    plan,
    report: {
      createWorkDirectory: lstatSync(workDirectory, { throwIfNoEntry: false }) === undefined,
      crewInstructions: crewInstructionsPlan(repo, config, config.project.crews),
      instructions: plan.instructions,
      localExclude: plan.localExclude,
      next: [
        ...config.project.crews.map((crew) => command(entry, repo, `crew join ${crew}`)),
        command(entry, repo, "work list"),
      ],
      workDirectory,
    },
  };
}

function applyScaffold(
  git: GitRunner,
  entry: string | undefined,
  repo: string,
  config: ProjectSettings,
) {
  const { plan, report } = scaffoldPlan(git, entry, repo, config);
  ensureDirectory(dirname(report.workDirectory));
  ensureDirectory(report.workDirectory);
  writeCrewInstructions(report.crewInstructions);
  applyInstructions(git, plan);
  return report;
}

/** `init` of the repository as the one app of its root. */
function initProject(
  io: Io,
  git: GitRunner,
  repo: string,
  values: Values,
  configured: ProjectSettings | undefined,
  ports: InitPorts,
): number {
  const configFile = join(repo, CONFIG_FILE_NAME);
  assertStateIgnored(git, repo);
  const requested = proposedConfig(values, basename(repo), configured);
  checkInit(configured, requested);
  scaffoldPlan(git, io.entry, repo, configured ?? requested.config);
  const { at, kit } = pinning(io, git, repo, configured?.launch, ports)();
  return withInitLock(repo, (varDir) => {
    const found = existingConfig(configFile);
    if (found === "workspace") {
      throw new ReasonedStoreError("init-config-conflict", CONFIG_CHANGED);
    }
    const existing = checkInit(found, requested);
    regularFile(join(varDir, "registry.json"));
    regularFile(join(varDir, "registry.lock"));
    const project = existing ?? requested.config;
    if (existing === undefined) {
      assertNoRegistry(varDir);
      writeJsonDurable(configFile, requested.source, { exclusive: true, mode: 0o644 });
    }
    const layout = loadLayout(repo);
    const registry = readRegistry(layout);
    const scaffold = applyScaffold(git, at.entry, repo, project);
    print(
      io,
      {
        app: project.project.id,
        configFile,
        crews: project.project.crews,
        defaultCrew: project.apps[project.project.id]!.defaultCrew,
        duplicate: existing !== undefined,
        kit,
        registryFile: layout.registryFile,
        revision: registry.revision,
        scaffold,
      },
      initText,
    );
    return EXIT_OK;
  });
}

/** `init` with `ports`. */
export const initWith =
  (ports: InitPorts): Handler =>
  async (io, root, args) => {
    try {
      const { positionals: paths, values } = parseOptions(INIT_OPTIONS, args, ["[PATH...]"]);
      const git = systemGit(io.env);
      const repo = primaryCheckout(git, root, "run init at the top of the primary checkout");
      const configured = existingConfig(join(repo, CONFIG_FILE_NAME));
      if (git(repo, ["ls-files", "--", STATE_DIR_NAME]) !== "") {
        throw new StoreError("state-dir-tracked");
      }
      if (paths.length > 0) {
        return await initApps(io, git, repo, paths, values, ports);
      }
      if (configured !== "workspace") {
        return initProject(io, git, repo, values, configured, ports);
      }
      // The options set up a new app.
      if (Object.keys(values).length > 0) {
        throw new StoreError("init-options-unsupported");
      }
      return initWorkspace(io, git, repo, ports);
    } catch (error) {
      return fail(io, error, "init");
    }
  };

export const init = initWith({ install: npmInstall, launch: {}, version: VERSION });
