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
import { fail, parseOptions, text, Usage, usage, type Values } from "../args.ts";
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

/** The primary checkout anchors the runtime state, including for registered linked worktrees. */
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
      "app-primary-root-required",
      "use --root with the primary checkout",
    );
  }
  return canonical;
}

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

function ensureProjectDirectory(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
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

function proposedConfig(values: Values, defaultApp: string, existing?: ProjectSettings) {
  const project = text(values, "app") ?? existing?.project.id ?? defaultApp;
  const previous = existing?.apps[existing.project.id];
  const name = text(values, "name") ?? previous?.name;
  const short = text(values, "short") ?? previous?.short;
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
      throw new Usage(error.message);
    }
    throw error;
  }
}

function sameInit(
  existing: ProjectSettings,
  requested: ReturnType<typeof proposedConfig>,
): boolean {
  const { config, values } = requested;
  return (
    (values.app === undefined || existing.project.id === config.project.id) &&
    (values.crew === undefined ||
      (existing.project.crews.length === config.project.crews.length &&
        existing.project.crews.every((crew, index) => config.project.crews[index] === crew))) &&
    (values.name === undefined ||
      existing.apps[existing.project.id]!.name === config.apps[config.project.id]!.name) &&
    (values.short === undefined ||
      existing.apps[existing.project.id]!.short === config.apps[config.project.id]!.short)
  );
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
  if (config !== undefined && !sameInit(config, requested)) {
    throw new StoreError("init-config-conflict");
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
 * created or updated, and `localExclude` names the repository's exclude file when Git does not yet
 * ignore it.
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
  const localExclude =
    tracked || isIgnored(git, folder, INSTRUCTIONS)
      ? null
      : git(folder, [
          "rev-parse",
          "--path-format=absolute",
          "--git-path",
          "info/exclude",
        ]).trimEnd();
  return {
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
  ensureProjectDirectory(dirname(report.workDirectory));
  ensureProjectDirectory(report.workDirectory);
  for (const { action, crew, path } of report.crewInstructions) {
    if (action === "create") {
      mkdirSync(dirname(path), { mode: 0o755, recursive: true });
      ensureProjectDirectory(dirname(path));
      writeDurable(path, placeholderInstructions(crew), { exclusive: true, mode: 0o644 });
    }
  }
  applyInstructions(git, plan);
  return report;
}

/** Write what `instructionsPlan` planned, refusing a file Git still does not ignore. */
function applyInstructions(git: GitRunner, plan: ReturnType<typeof instructionsPlan>): void {
  const { existing, folder, localExclude, tracked, updated } = plan;
  if (tracked) {
    return;
  }
  if (localExclude !== null) {
    ensureProjectDirectory(dirname(localExclude));
    const previous = regularFile(localExclude) ? readFileSync(localExclude, "utf8") : "";
    const line = previous.includes("\r\n") ? "\r\n" : "\n";
    const prefix = previous === "" || previous.endsWith("\n") ? "" : line;
    appendFileSync(localExclude, `${prefix}/${INSTRUCTIONS}${line}`, { mode: 0o644 });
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
  const varDir = join(repo, STATE_DIR_NAME);
  ensureProjectDirectory(varDir);
  const lock = join(varDir, "init.lock");
  regularFile(lock);
  return withLock(
    lock,
    () => {
      const layout = loadLayout(repo);
      if (projectSettings(layout) !== undefined) {
        throw new StoreError("init-config-conflict");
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
    },
    { timeoutSeconds: 30 },
  );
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
        throw new StoreError("shared-workspace-layout");
      }
      return initWorkspace(io, git, repo);
    }
    assertStateIgnored(git, repo);
    const varDir = join(repo, STATE_DIR_NAME);
    const requested = proposedConfig(values, basename(repo), configured);
    checkInit(configured, requested);
    scaffoldPlan(git, io.entry, repo, configured ?? requested.config);
    ensureProjectDirectory(varDir);
    const lock = join(varDir, "init.lock");
    regularFile(lock);
    return withLock(
      lock,
      () => {
        const found = existingConfig(configFile);
        if (found === "workspace") {
          throw new StoreError("init-config-conflict");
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
      },
      { timeoutSeconds: 30 },
    );
  } catch (error) {
    return fail(io, error, (error) => usage(io, "init", INIT_OPTIONS, error));
  }
};
