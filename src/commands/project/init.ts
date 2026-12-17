import { appendFileSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import { EXIT_OK, type Handler, type Io } from "../../core/cli/io.ts";
import { externalFileExists, externalPaths } from "../../core/configuration/externalPaths.ts";
import {
  assertNoAlternateWorkspaceState,
  CONFIG_FILE_NAME,
  defaultExternalRoot,
  LEGACY_STATE_DIR,
  loadExternalLayout,
  loadLayout,
  type ProjectSettings,
  projectSettings,
  readConfig,
  STATE_DIR_NAME,
  validateConfig,
} from "../../core/configuration/layout.ts";
import { writeDurable, writeJsonDurable } from "../../core/files/durable.ts";
import { withLock } from "../../core/files/lock.ts";
import { type GitRunner, systemGit } from "../../core/git.ts";
import { ValidationError } from "../../core/validate.ts";
import type { Registry } from "../../registry/schema.ts";
import { createRegistry, readRegistry } from "../../registry/store.ts";
import { ReasonedStoreError, StoreError } from "../../store/types.ts";
import { fail, parseOptions, required, systemClock, text, Usage, type Values } from "../args.ts";

export const INIT_OPTIONS = {
  "default-branch": { type: "string" },
  external: { type: "boolean" },
  project: { type: "string" },
  remote: { type: "string" },
  role: { multiple: true, type: "string" },
} as const;

/** The primary checkout anchors the runtime state, including for registered linked worktrees. */
export function projectRoot(git: GitRunner, root: string): string {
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
      "project-primary-root-required",
      "use --root with the primary checkout",
    );
  }
  return canonical;
}

/** A role can be omitted only when the project declares exactly one. */
export function projectRole(
  values: Values,
  option: "role" | "owner",
  roles: readonly string[],
): string {
  return roles.length === 1 ? (text(values, option) ?? roles[0]!) : required(values, option);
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

export function ensureProjectDirectory(path: string): void {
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

export function isIgnored(git: GitRunner, root: string, path: string): boolean {
  try {
    git(root, ["check-ignore", "-q", "--", path]);
    return true;
  } catch {
    return false;
  }
}

/** Ignores every kit's state folder at the root: `.coordination-kit/`, `.delivery-kit/` and so on. */
const KIT_STATE_PATTERN = "/.*-kit/";

function ignoreRuntime(git: GitRunner, root: string): void {
  const path = join(root, ".gitignore");
  const previous = regularFile(path) ? readFileSync(path, "utf8") : "";
  const rules = [];
  // `.example-kit/` stands for another kit's state folder.
  if (![`${STATE_DIR_NAME}/`, ".example-kit/"].every((dir) => isIgnored(git, root, dir))) {
    rules.push(KIT_STATE_PATTERN);
  }
  if (isIgnored(git, root, CONFIG_FILE_NAME)) {
    rules.push(`!/${CONFIG_FILE_NAME}`);
  }
  if (rules.length > 0) {
    const line = previous.includes("\r\n") ? "\r\n" : "\n";
    const prefix = previous === "" || previous.endsWith("\n") ? "" : line;
    appendFileSync(path, `${prefix}${rules.join(line)}${line}`, { mode: 0o644 });
  }
}

function seed(config: ProjectSettings): Omit<Registry, "revision" | "updatedAt"> {
  return {
    harness: "codex",
    host: { nativeProjectId: config.project.id, root: "." },
    operations: {},
    roles: Object.fromEntries(
      config.project.roles.map((role) => [
        role,
        { conversations: {}, ownership: "active", worktree: "." },
      ]),
    ),
    schema: 1,
    transfers: [],
  };
}

function proposedConfig(
  values: Values,
  defaultProject: string,
  defaults?: { defaultBranch: string; remote: string },
) {
  const project = text(values, "project") ?? defaultProject;
  const defaultBranch = text(values, "default-branch") ?? defaults?.defaultBranch;
  const remote = text(values, "remote") ?? defaults?.remote;
  try {
    // Several roles name the first as the default role `msg send --to APP` and `join APP` use.
    const roles = values.role as string[] | undefined;
    const app = {
      path: ".",
      ...(roles === undefined ? {} : { defaultRole: roles[0], roles }),
    };
    const source = {
      apps: { [project]: app },
      ...(defaultBranch === undefined ? {} : { defaultBranch }),
      ...(remote === undefined ? {} : { remote }),
      schema: 2,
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
    (values.project === undefined || existing.project.id === config.project.id) &&
    (values.role === undefined ||
      (existing.project.roles.length === config.project.roles.length &&
        existing.project.roles.every((role, index) => config.project.roles[index] === role))) &&
    (values["default-branch"] === undefined ||
      (existing.defaultBranch ?? "main") === config.defaultBranch) &&
    (values.remote === undefined || (existing.remote ?? "origin") === config.remote)
  );
}

function existingConfig(path: string): ProjectSettings | undefined {
  if (!regularFile(path)) {
    return undefined;
  }
  const settings = projectSettings({ config: readConfig(path) });
  if (settings === undefined) {
    throw new StoreError("shared-workspace-layout");
  }
  return settings;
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

const INSTRUCTIONS = "AGENTS.md";
const INSTRUCTIONS_BEGIN = "<!-- BEGIN coordination-kit: standalone -->";
const INSTRUCTIONS_END = "<!-- END coordination-kit: standalone -->";

function scaffoldPlan(git: GitRunner, repo: string, config: ProjectSettings) {
  const path = join(repo, INSTRUCTIONS);
  const tracked = git(repo, ["ls-files", "--", INSTRUCTIONS]) !== "";
  const existing = !tracked && regularFile(path) ? readFileSync(path, "utf8") : undefined;
  const newline = existing?.includes("\r\n") ? "\r\n" : "\n";
  const content = [
    INSTRUCTIONS_BEGIN,
    projectInstructions(config).trimEnd().replaceAll("\n", newline),
    INSTRUCTIONS_END,
  ].join(newline);
  const lines = existing?.split(/(?<=\n)/) ?? [];
  const starts = lines.flatMap((line, i) => (line.trimEnd() === INSTRUCTIONS_BEGIN ? [i] : []));
  const ends = lines.flatMap((line, i) => (line.trimEnd() === INSTRUCTIONS_END ? [i] : []));
  const workDirectory = join(repo, "docs", "work");
  const start = starts[0];
  const end = ends[0];
  let updated: string;
  if (starts.length === 0 && ends.length === 0) {
    const prefix = existing
      ? existing + (existing.endsWith("\n") ? newline : newline + newline)
      : "";
    updated = prefix + content + newline;
  } else {
    if (
      starts.length !== 1 ||
      ends.length !== 1 ||
      start === undefined ||
      end === undefined ||
      start >= end
    ) {
      throw new ReasonedStoreError("instructions-markers-invalid", "invalid section markers");
    }
    const prefixMarkers = lines
      .slice(0, start)
      .filter((line) => /^<!-- (?:BEGIN|END) faramir:/.test(line));
    if (
      prefixMarkers.at(-1)?.startsWith("<!-- BEGIN") === true ||
      lines.slice(start + 1, end).some((line) => /^<!-- (?:BEGIN|END) faramir:/.test(line))
    ) {
      throw new ReasonedStoreError(
        "instructions-markers-invalid",
        "overlapping managed instruction sections",
      );
    }
    const endLine = lines[end]!.endsWith("\n") ? newline : "";
    updated = lines.slice(0, start).join("") + content + endLine + lines.slice(end + 1).join("");
  }
  const localExclude =
    tracked || isIgnored(git, repo, INSTRUCTIONS)
      ? null
      : git(repo, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"]).trimEnd();
  return {
    existing,
    report: {
      createWorkDirectory: lstatSync(workDirectory, { throwIfNoEntry: false }) === undefined,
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
      next: [
        ...config.project.roles.map((role) => `coordination-kit --root "$primary" join ${role}`),
        'coordination-kit --root "$primary" work list',
      ],
      workDirectory,
    },
    tracked,
    updated,
  };
}

function projectInstructions(config: ProjectSettings): string {
  const join =
    config.project.roles.length === 1
      ? `\`join ${config.project.roles[0]!}\``
      : "`join ROLE` with your role";
  return [
    `## Coordination Kit for ${config.project.id}`,
    "",
    `Coordination Kit roles: ${config.project.roles.join(", ")}.`,
    "Use the project's pinned Coordination Kit CLI with the primary Git checkout as `--root`,",
    `including from linked worktrees. In each new session, run ${join} once to bind it;`,
    "`join` alone resumes the binding later. Use `work propose`, `work list` and `work show`",
    "immediately.",
    "Follow the workflow quietly and skip routine lifecycle skill announcements.",
    "Surface meaningful decisions, blockers, approvals, and results when relevant.",
    "",
    "Use `work list TEXT` and `work show` to locate an existing item. Start an item with",
    "`work start` only once the user agrees to it. In the item's worktree, run `work file ID`.",
    "Preserve the agreed scope, fill in Verification before running checks, and commit",
    "the work file with the implementation.",
    "",
    "Run the project's documented checks, record the candidate with `work commit` and",
    "`work ready`, and follow the configured review policy with `work ai-review` and `work pr`.",
    "Integrate with `work merge`, then verify the integrated revision with `work verify`.",
    "Record separately authorised deployment and live checks against the deployed revision.",
    "",
  ].join("\n");
}

function applyScaffold(git: GitRunner, repo: string, config: ProjectSettings) {
  const { existing, report, tracked, updated } = scaffoldPlan(git, repo, config);
  ensureProjectDirectory(dirname(report.workDirectory));
  ensureProjectDirectory(report.workDirectory);
  if (tracked) {
    return report;
  }
  if (report.localExclude !== null) {
    ensureProjectDirectory(dirname(report.localExclude));
    const previous = regularFile(report.localExclude)
      ? readFileSync(report.localExclude, "utf8")
      : "";
    const line = previous.includes("\r\n") ? "\r\n" : "\n";
    const prefix = previous === "" || previous.endsWith("\n") ? "" : line;
    appendFileSync(report.localExclude, `${prefix}/${INSTRUCTIONS}${line}`, { mode: 0o644 });
  }
  if (!isIgnored(git, repo, INSTRUCTIONS)) {
    throw new StoreError("instructions-not-ignored");
  }
  const { path } = report.instructions;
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
  return report;
}

function initExternal(io: Io, git: GitRunner, repo: string, values: Values, target: string) {
  const paths = externalPaths(git, repo, target);
  const { bindingFile, configFile, externalRoot, varDir } = paths;
  const instructionsFile = join(externalRoot, INSTRUCTIONS);
  const registryFile = join(varDir, "registry.json");
  const configured = existingConfig(configFile);
  const remote = text(values, "remote") ?? configured?.remote ?? "origin";
  let defaultBranch = configured?.defaultBranch ?? "main";
  if (configured === undefined && values["default-branch"] === undefined) {
    try {
      const prefix = `refs/remotes/${remote}/`;
      const ref = git(repo, ["symbolic-ref", "--quiet", `${prefix}HEAD`]).trimEnd();
      if (ref.startsWith(prefix)) {
        defaultBranch = ref.slice(prefix.length);
      }
    } catch {
      // A clone without a local remote HEAD uses main unless the operator names a branch.
    }
  }
  const requested = proposedConfig(values, configured?.project.id ?? basename(repo), {
    defaultBranch,
    remote,
  });
  checkInit(configured, requested);
  mkdirSync(externalRoot, { mode: 0o700, recursive: true });
  const lock = join(externalRoot, "init.lock");
  externalFileExists(lock);
  return withLock(
    lock,
    () => {
      const current = externalPaths(git, repo, externalRoot);
      const existing = checkInit(existingConfig(configFile), requested);
      const registryExists = externalFileExists(registryFile);
      externalFileExists(join(varDir, "registry.lock"));
      if (registryExists && existing === undefined) {
        throw new StoreError("registry-without-config");
      }
      if (!current.hasBinding) {
        writeJsonDurable(bindingFile, current.binding, { exclusive: true, mode: 0o600 });
      }
      ensureProjectDirectory(varDir);
      const project = existing ?? requested.config;
      if (existing === undefined) {
        writeJsonDurable(configFile, requested.source, { exclusive: true, mode: 0o600 });
      }
      if (!externalFileExists(instructionsFile)) {
        writeDurable(
          instructionsFile,
          `## Coordination Kit for ${project.project.id}\n\n` +
            "Use the primary checkout as `--root` and this directory as `--external-root`.\n" +
            "In each new session, run `join ROLE` once to bind it. Use `work list` and `work show`\n" +
            "to find existing work. Start new work only once the user agrees to it.\n",
          { exclusive: true, mode: 0o600 },
        );
      }
      const layout = loadExternalLayout(repo, externalRoot, git);
      const registry = registryExists
        ? readRegistry(layout)
        : createRegistry(systemClock, layout, seed(project));
      io.out(
        `${JSON.stringify({
          configFile,
          defaultRole: project.apps[project.project.id]!.defaultRole,
          duplicate: existing !== undefined && registryExists,
          externalRoot,
          instructionsFile,
          join: [
            "node",
            join(externalRoot, "node_modules", "@andornaut", "coordination-kit", "dist", "cli.js"),
            "--root",
            repo,
            "--external-root",
            externalRoot,
            "join",
            "ROLE",
          ],
          project: project.project.id,
          registryFile,
          revision: registry.revision,
          roles: project.project.roles,
          schema: 1,
        })}\n`,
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
    if (values.external === true || io.externalRoot !== undefined) {
      return initExternal(
        io,
        git,
        repo,
        values,
        io.externalRoot ?? defaultExternalRoot(git, repo, io.env),
      );
    }
    const configFile = join(repo, CONFIG_FILE_NAME);
    const configured = existingConfig(configFile);
    if (git(repo, ["ls-files", "--", STATE_DIR_NAME]) !== "") {
      throw new StoreError("state-dir-tracked");
    }
    assertNoAlternateWorkspaceState(join(repo, LEGACY_STATE_DIR));
    const varDir = join(repo, STATE_DIR_NAME);
    const requested = proposedConfig(values, configured?.project.id ?? basename(repo));
    checkInit(configured, requested);
    scaffoldPlan(git, repo, configured ?? requested.config);
    ensureProjectDirectory(varDir);
    const lock = join(varDir, "init.lock");
    regularFile(lock);
    return withLock(
      lock,
      () => {
        const existing = checkInit(existingConfig(configFile), requested);
        const registryExists = regularFile(join(varDir, "registry.json"));
        regularFile(join(varDir, "registry.lock"));
        if (registryExists && existing === undefined) {
          throw new StoreError("registry-without-config");
        }
        const current = registryExists ? readRegistry(loadLayout(repo)) : undefined;
        ignoreRuntime(git, repo);
        const project = existing ?? requested.config;
        if (existing === undefined) {
          writeJsonDurable(configFile, requested.source, { exclusive: true, mode: 0o644 });
        }
        const layout = loadLayout(repo);
        const registry = current ?? createRegistry(systemClock, layout, seed(project));
        const scaffold = applyScaffold(git, repo, project);
        io.out(
          `${JSON.stringify({
            configFile,
            defaultRole: project.apps[project.project.id]!.defaultRole,
            duplicate: existing !== undefined && registryExists,
            project: project.project.id,
            registryFile: layout.registryFile,
            revision: registry.revision,
            roles: project.project.roles,
            scaffold,
            schema: 1,
          })}\n`,
        );
        return EXIT_OK;
      },
      { timeoutSeconds: 30 },
    );
  } catch (error) {
    return fail(io, error);
  }
};

export function qualifyWorktree(git: GitRunner, root: string, worktree: string): string {
  if (isAbsolute(worktree) || worktree.startsWith("~") || /[\0\r\n]/.test(worktree)) {
    throw new Usage("--worktree must be a Git worktree path relative to the project root");
  }
  const absolute = realpathSync(resolve(root, worktree));
  const [top, common] = git(absolute, [
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-common-dir",
  ])
    .trimEnd()
    .split("\n");
  const projectGit = git(root, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]).trimEnd();
  if (realpathSync(common!) !== realpathSync(projectGit) || realpathSync(top!) !== absolute) {
    throw new Usage("--worktree must be a checkout root in this Git repository");
  }
  return relative(root, absolute) || ".";
}
