import { appendFileSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { command } from "../../core/cli/command.ts";
import { EXIT_OK, type Handler, print } from "../../core/cli/io.ts";
import { crewInstructionsPath, declaredCrew } from "../../core/configuration/instructions.ts";
import {
  CONFIG_FILE_NAME,
  type Layout,
  loadLayout,
  type ProjectSettings,
  projectSettings,
  readConfig,
  STATE_DIR_NAME,
  validateConfig,
} from "../../core/configuration/layout.ts";
import { writeDurable, writeJsonDurable } from "../../core/files/durable.ts";
import { withLock } from "../../core/files/lock.ts";
import { type GitRunner, isIgnored, systemGit } from "../../core/git.ts";
import { ValidationError } from "../../core/validate.ts";
import { readRegistry } from "../../registry/store.ts";
import { ReasonedStoreError, StoreError } from "../../store/types.ts";
import { fail, parseOptions, text, Usage, type Values } from "../args.ts";
import { initText, initWorkspaceText } from "./initText.ts";
import {
  INSTRUCTIONS,
  managedSection,
  newlineOf,
  type SectionScope,
  standaloneScope,
  withSection,
  workspaceFolders,
} from "./instructions.ts";

export const INIT_OPTIONS = {
  app: { type: "string" },
  crew: { multiple: true, type: "string" },
  name: { type: "string" },
  short: { type: "string" },
} as const;

/** The root `init` sets up: the top of a primary checkout, never a linked worktree or a folder below. */
function projectRoot(git: GitRunner, root: string): string {
  const canonical = realpathSync(root);
  const [top, gitDir, common] = git(canonical, [
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-dir",
    "--git-common-dir",
  ])
    .trimEnd()
    .split("\n");
  if (realpathSync(top!) !== canonical || realpathSync(gitDir!) !== realpathSync(common!)) {
    throw new ReasonedStoreError(
      "checkout-not-primary",
      "run init at the top of the primary checkout",
    );
  }
  return canonical;
}

const STATE_DIR_MODE = 0o700;
/** The configuration read before the lock no longer matches the one read under it. */
const CONFIG_CHANGED = `${CONFIG_FILE_NAME} changed during init: run init again`;

/** Mutating commands do not follow an existing symlink when inspecting their own file paths. */
function regularFile(path: string): boolean {
  try {
    if (!lstatSync(path).isFile()) {
      throw new ReasonedStoreError("path-conflict", `${basename(path)} is not a regular file`);
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/** Create `path` unless it exists: a tracked folder with the default mode, the state folder private. */
function ensureDirectory(path: string, mode?: number): void {
  try {
    mkdirSync(path, mode === undefined ? {} : { mode });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  }
  if (!lstatSync(path).isDirectory()) {
    throw new ReasonedStoreError("path-conflict", `${basename(path)} is not a directory`);
  }
}

/**
 * The store refuses a state directory Git does not ignore. `init` never edits `.gitignore`, so it
 * refuses before writing anything rather than create state the store cannot use.
 */
function assertStateIgnored(git: GitRunner, root: string): void {
  const state = lstatSync(join(root, STATE_DIR_NAME), { throwIfNoEntry: false });
  if (state !== undefined && !state.isDirectory()) {
    throw new ReasonedStoreError("path-conflict", `${STATE_DIR_NAME} is not a directory`);
  }
  if (!isIgnored(git, root, `${STATE_DIR_NAME}/`)) {
    throw new ReasonedStoreError("state-not-ignored", `add /${STATE_DIR_NAME}/ to .gitignore`);
  }
}

/** The folder of an app checkout's worker worktrees, one per work item. */
const WORKTREES = ".worktrees/";

const SLUG_FORM = "lowercase letters, digits, dashes and underscores";

/**
 * A configuration issue of the app `init` proposes, worded as a problem with the option that
 * supplies the value: the configuration file it would go into does not exist yet.
 */
function optionProblem(issue: string, app: string, values: Values): string {
  const at = `/apps/${app}`;
  const separator = issue.startsWith(at) ? issue.indexOf(": ", at.length) : -1;
  if (separator === -1) {
    return issue;
  }
  const field = issue.slice(at.length, separator);
  const message = issue.slice(separator + 2);
  const quoted = JSON.stringify(app);
  if (field === "") {
    return values.app === undefined
      ? `--app ID: the app ID defaults to the checkout directory's name, and ${message}; pass an ID of ${SLUG_FORM}`
      : `--app ID: ${message}; use ${SLUG_FORM}`;
  }
  if (field === "/short") {
    return `--short SHORT: ${message}; pass a short name of ${SLUG_FORM} for app ${quoted}`;
  }
  if (field === "/name") {
    return `--name NAME: ${message}; pass a display name for app ${quoted}`;
  }
  if (/^\/(crews|defaultCrew)(\/|$)/.test(field)) {
    return `--crew CREW: ${message}; a crew name is ${SLUG_FORM}`;
  }
  return issue;
}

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

/** The options whose value differs from the existing configuration, each with what changes it. */
function initConflicts(
  existing: ProjectSettings,
  requested: ReturnType<typeof proposedConfig>,
): string[] {
  const { config, values } = requested;
  const id = existing.project.id;
  const same = {
    app: id === config.project.id,
    crew:
      existing.project.crews.length === config.project.crews.length &&
      existing.project.crews.every((crew, index) => config.project.crews[index] === crew),
    name: existing.apps[id]!.name === config.apps[config.project.id]!.name,
    short: existing.apps[id]!.short === config.apps[config.project.id]!.short,
  };
  const change = {
    app: `--app differs from app ${id} of ${CONFIG_FILE_NAME}: omit it, or run app rename ${id} NEW`,
    crew: `--crew differs from the crews of ${id} in ${CONFIG_FILE_NAME}: omit it`,
    name: `--name differs from the name of ${id} in ${CONFIG_FILE_NAME}: omit it`,
    short: `--short differs from the short name of ${id} in ${CONFIG_FILE_NAME}: omit it`,
  };
  return (["app", "crew", "name", "short"] as const)
    .filter((option) => values[option] !== undefined && !same[option])
    .map((option) => change[option]);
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
  requested: ReturnType<typeof proposedConfig>,
): ProjectSettings | undefined {
  const conflicts = config === undefined ? [] : initConflicts(config, requested);
  if (conflicts.length > 0) {
    throw new ReasonedStoreError("init-config-conflict", conflicts.join("; "));
  }
  return config;
}

/**
 * The placeholder crew instructions `init` writes for a crew without them; Coordination Kit never
 * reads them.
 */
function placeholderInstructions(crew: string): string {
  return [
    `# ${crew}`,
    "",
    "This crew's instructions: its responsibilities, boundaries and how it works with the other " +
      "crews.",
    "",
  ].join("\n");
}

/**
 * Each declared crew's instructions under the configured instructions root, created when missing
 * and otherwise kept as they are. A single-crew project needs no crew instructions.
 */
function crewInstructionsPlan(repo: string, config: ProjectSettings) {
  return config.project.crews.filter(declaredCrew).flatMap((crew) => {
    const path = crewInstructionsPath(repo, config, crew);
    return path === null ? [] : [{ action: regularFile(path) ? "preserve" : "create", crew, path }];
  });
}

/**
 * The managed section of the AGENTS.md in `folder`: unless Git tracks the file, its section is
 * created or updated. `excluded` are the lines for the repository's exclude file `localExclude`:
 * that file and the folder of the worker worktrees, unless Git already ignores them.
 */
function instructionsPlan(
  git: GitRunner,
  entry: string | undefined,
  folder: string,
  scope: SectionScope,
) {
  const path = join(folder, INSTRUCTIONS);
  const tracked = git(folder, ["ls-files", "--", INSTRUCTIONS]) !== "";
  const existing = !tracked && regularFile(path) ? readFileSync(path, "utf8") : undefined;
  const content = managedSection(entry, scope, newlineOf(existing));
  const updated = withSection(existing, content);
  const excluded = [
    ...(tracked || isIgnored(git, folder, INSTRUCTIONS) ? [] : [`/${INSTRUCTIONS}`]),
    ...(isIgnored(git, folder, WORKTREES) ? [] : [`/${WORKTREES}`]),
  ];
  const localExclude =
    excluded.length === 0
      ? null
      : git(folder, [
          "rev-parse",
          "--path-format=absolute",
          "--git-path",
          "info/exclude",
        ]).trimEnd();
  return {
    excluded,
    existing,
    folder,
    instructions: {
      action: tracked
        ? "preserve-tracked"
        : existing === undefined
          ? "create"
          : existing === updated
            ? "preserve"
            : "update",
      content,
      path,
    },
    localExclude,
    tracked,
    updated,
  };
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
      crewInstructions: crewInstructionsPlan(repo, config),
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
  for (const { action, crew, path } of report.crewInstructions) {
    if (action === "create") {
      mkdirSync(dirname(path), { mode: 0o755, recursive: true });
      ensureDirectory(dirname(path));
      writeDurable(path, placeholderInstructions(crew), { exclusive: true, mode: 0o644 });
    }
  }
  applyInstructions(git, plan);
  return report;
}

/** Write what `instructionsPlan` planned, refusing a file Git still does not ignore. */
function applyInstructions(git: GitRunner, plan: ReturnType<typeof instructionsPlan>): void {
  const { excluded, existing, folder, localExclude, tracked, updated } = plan;
  if (localExclude !== null) {
    ensureDirectory(dirname(localExclude));
    const previous = regularFile(localExclude) ? readFileSync(localExclude, "utf8") : "";
    const line = previous.includes("\r\n") ? "\r\n" : "\n";
    const prefix = previous === "" || previous.endsWith("\n") ? "" : line;
    const lines = excluded.map((pattern) => `${pattern}${line}`).join("");
    appendFileSync(localExclude, `${prefix}${lines}`, { mode: 0o644 });
  }
  if (tracked) {
    return;
  }
  if (!isIgnored(git, folder, INSTRUCTIONS)) {
    throw new StoreError("instructions-not-ignored");
  }
  const { path } = plan.instructions;
  if (updated !== existing) {
    writeDurable(
      path,
      updated,
      existing === undefined
        ? { exclusive: true, mode: 0o644 }
        : {
            mode: lstatSync(path).mode & 0o777,
            onStage(stage) {
              if (
                stage === "synced" &&
                (!regularFile(path) || readFileSync(path, "utf8") !== existing)
              ) {
                throw new Error(`${INSTRUCTIONS} changed during setup`);
              }
            },
          },
    );
  }
}

/** Run `action` under the init lock of the private state directory, created when missing. */
function withInitLock<T>(repo: string, action: (varDir: string) => T): T {
  const varDir = join(repo, STATE_DIR_NAME);
  ensureDirectory(varDir, STATE_DIR_MODE);
  const lock = join(varDir, "init.lock");
  regularFile(lock);
  return withLock(lock, () => action(varDir), { timeoutSeconds: 30 });
}

/**
 * The plans of a workspace's sections, one per folder, and the apps whose checkout cannot be read.
 */
function workspacePlans(git: GitRunner, entry: string | undefined, layout: Layout) {
  const { folders, unavailable } = workspaceFolders(git, layout);
  return {
    plans: folders.map(({ apps, folder, scope }) => ({
      apps,
      plan: instructionsPlan(git, entry, folder, scope),
    })),
    unavailable,
  };
}

/**
 * `init` on a workspace of several apps: the configuration stays as it is, and the root and each
 * app checkout get the managed section under the rules of a standalone root's.
 */
function initWorkspace(io: Parameters<Handler>[0], git: GitRunner, repo: string): number {
  assertStateIgnored(git, repo);
  workspacePlans(git, io.entry, loadLayout(repo));
  return withInitLock(repo, () => {
    const layout = loadLayout(repo);
    if (projectSettings(layout) !== undefined) {
      throw new ReasonedStoreError("init-config-conflict", CONFIG_CHANGED);
    }
    const registry = readRegistry(layout);
    const { plans, unavailable } = workspacePlans(git, io.entry, layout);
    for (const { plan } of plans) {
      applyInstructions(git, plan);
    }
    print(
      io,
      {
        apps: Object.keys(layout.config.apps),
        configFile: layout.configFile,
        duplicate: true,
        instructions: plans.map(({ apps, plan }) => ({
          ...plan.instructions,
          apps,
          localExclude: plan.localExclude,
        })),
        registryFile: layout.registryFile,
        revision: registry.revision,
        unavailable,
      },
      initWorkspaceText,
    );
    return EXIT_OK;
  });
}

export const init: Handler = (io, root, args) => {
  try {
    const { values } = parseOptions(INIT_OPTIONS, args);
    const git = systemGit(io.env);
    const repo = projectRoot(git, root);
    const configFile = join(repo, CONFIG_FILE_NAME);
    const configured = existingConfig(configFile);
    if (git(repo, ["ls-files", "--", STATE_DIR_NAME]) !== "") {
      throw new StoreError("state-dir-tracked");
    }
    if (configured === "workspace") {
      // The options set up a new standalone root.
      if (Object.keys(values).length > 0) {
        throw new StoreError("init-options-unsupported");
      }
      return initWorkspace(io, git, repo);
    }
    assertStateIgnored(git, repo);
    const requested = proposedConfig(values, basename(repo), configured);
    checkInit(configured, requested);
    scaffoldPlan(git, io.entry, repo, configured ?? requested.config);
    return withInitLock(repo, (varDir) => {
      const found = existingConfig(configFile);
      if (found === "workspace") {
        throw new ReasonedStoreError("init-config-conflict", CONFIG_CHANGED);
      }
      const existing = checkInit(found, requested);
      const registryExists = regularFile(join(varDir, "registry.json"));
      regularFile(join(varDir, "registry.lock"));
      if (registryExists && existing === undefined) {
        throw new StoreError("registry-without-config");
      }
      const project = existing ?? requested.config;
      if (existing === undefined) {
        writeJsonDurable(configFile, requested.source, { exclusive: true, mode: 0o644 });
      }
      const layout = loadLayout(repo);
      const registry = readRegistry(layout);
      const scaffold = applyScaffold(git, io.entry, repo, project);
      print(
        io,
        {
          app: project.project.id,
          configFile,
          crews: project.project.crews,
          defaultCrew: project.apps[project.project.id]!.defaultCrew,
          duplicate: existing !== undefined,
          registryFile: layout.registryFile,
          revision: registry.revision,
          scaffold,
        },
        initText,
      );
      return EXIT_OK;
    });
  } catch (error) {
    return fail(io, error, "init");
  }
};
