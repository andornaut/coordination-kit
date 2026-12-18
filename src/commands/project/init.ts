import { appendFileSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { EXIT_OK, type Handler, jsonLine } from "../../core/cli/io.ts";
import { declaredRole, roleInstructionsPath } from "../../core/configuration/instructions.ts";
import {
  assertNoAlternateWorkspaceState,
  CONFIG_FILE_NAME,
  LEGACY_STATE_DIR,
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
import type { Registry } from "../../registry/schema.ts";
import { createRegistry, readRegistry } from "../../registry/store.ts";
import { ReasonedStoreError, StoreError } from "../../store/types.ts";
import {
  fail,
  parseOptions,
  required,
  systemClock,
  text,
  Usage,
  usage,
  type Values,
} from "../args.ts";

export const INIT_OPTIONS = {
  app: { type: "string" },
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
      "app-primary-root-required",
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

function seed(config: ProjectSettings): Omit<Registry, "revision" | "updatedAt"> {
  return {
    harness: "codex",
    host: { nativeProjectId: config.project.id, root: "." },
    operations: {},
    roles: Object.fromEntries(
      config.project.roles.map((role) => [role, { conversations: {}, ownership: "active" }]),
    ),
    schema: 1,
    transfers: [],
  };
}

function proposedConfig(values: Values, defaultApp: string) {
  const project = text(values, "app") ?? defaultApp;
  try {
    // Several roles name the first as the default role `msg send --to APP` and `role join APP` use,
    // and keep their instructions in the default instructions root `docs/roles`.
    const roles = values.role as string[] | undefined;
    const app = {
      path: ".",
      ...(roles === undefined ? {} : { defaultRole: roles[0], roles }),
    };
    const source = {
      apps: { [project]: app },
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
    (values.app === undefined || existing.project.id === config.project.id) &&
    (values.role === undefined ||
      (existing.project.roles.length === config.project.roles.length &&
        existing.project.roles.every((role, index) => config.project.roles[index] === role)))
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

/**
 * The placeholder role instructions `init` writes for a role without them; Coordination Kit never
 * reads them.
 */
function placeholderInstructions(role: string): string {
  return [
    `# ${role}`,
    "",
    "This role's instructions: its responsibilities, boundaries and how it works with the other " +
      "roles.",
    "",
  ].join("\n");
}

/**
 * Each declared role's instructions under the configured instructions root, created when missing
 * and otherwise kept as they are. A single-role project needs no role instructions.
 */
function roleInstructionsPlan(repo: string, config: ProjectSettings) {
  return config.project.roles.filter(declaredRole).flatMap((role) => {
    const path = roleInstructionsPath(repo, config, role);
    return path === null ? [] : [{ action: regularFile(path) ? "preserve" : "create", path, role }];
  });
}

const INSTRUCTIONS = "AGENTS.md";
const INSTRUCTIONS_BEGIN = "<!-- BEGIN coordination-kit: standalone -->";
const INSTRUCTIONS_END = "<!-- END coordination-kit: standalone -->";

/** A word the shell reads back unchanged: as is when it is plain, else single-quoted. */
function shellWord(word: string): string {
  return /^[\w@%+=:,./-]+$/u.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

/** The invoked entry with the absolute root, or the installed command for in-process callers. */
function command(entry: string | undefined, repo: string, args: string): string {
  const cli = entry === undefined ? "coordination-kit" : `node ${shellWord(entry)}`;
  return `${cli} --root ${shellWord(repo)} ${args}`;
}

function scaffoldPlan(
  git: GitRunner,
  entry: string | undefined,
  repo: string,
  config: ProjectSettings,
) {
  const path = join(repo, INSTRUCTIONS);
  const tracked = git(repo, ["ls-files", "--", INSTRUCTIONS]) !== "";
  const existing = !tracked && regularFile(path) ? readFileSync(path, "utf8") : undefined;
  const newline = existing?.includes("\r\n") ? "\r\n" : "\n";
  const content = [
    INSTRUCTIONS_BEGIN,
    projectInstructions(entry, repo, config).trimEnd().replaceAll("\n", newline),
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
        ...config.project.roles.map((role) => command(entry, repo, `role join ${role}`)),
        command(entry, repo, "work list"),
      ],
      roleInstructions: roleInstructionsPlan(repo, config),
      workDirectory,
    },
    tracked,
    updated,
  };
}

function projectInstructions(
  entry: string | undefined,
  repo: string,
  config: ProjectSettings,
): string {
  const join =
    config.project.roles.length === 1
      ? `\`role join ${config.project.roles[0]!}\``
      : "`role join ROLE` with your role";
  return [
    `## Coordination Kit for ${config.project.id}`,
    "",
    `Coordination Kit roles: ${config.project.roles.join(", ")}.`,
    "Run every Coordination Kit command with this exact prefix, including from linked",
    "worktrees; a shell function such as `ck` does not persist between an agent's commands:",
    "",
    `\`${command(entry, repo, "COMMAND")}\``,
    "",
    `In each new session, run ${join} once to bind it; \`role join\` alone resumes the binding`,
    "later. Use `work new`, `work list` and `work show` immediately.",
    "Follow the workflow quietly and skip routine lifecycle skill announcements.",
    "Surface meaningful decisions, blockers, approvals, and results when relevant.",
    "",
    "Use `work list TEXT` and `work show` to locate an existing item. Write a new item with",
    "`work new ID --title TEXT --scope TEXT`, which writes its work file and index row, and",
    "commit both to the default branch; the file's status records the approval. Start an",
    "item with `work start` only once the user agrees to it, and work in a worktree at",
    "`.worktrees/ID` on branch `ID`. Preserve the agreed scope and fill in Verification",
    "before running checks.",
    "",
    "Run the app's documented checks and the configured review with `work ai-review`,",
    "then record the candidate with `work ready ID --summary TEXT --evidence REF`.",
    "Integrate it, then verify the integrated revision with `work verify`.",
    "Record separately authorised deployment and live checks against the deployed revision.",
    "",
  ].join("\n");
}

function applyScaffold(
  git: GitRunner,
  entry: string | undefined,
  repo: string,
  config: ProjectSettings,
) {
  const { existing, report, tracked, updated } = scaffoldPlan(git, entry, repo, config);
  ensureProjectDirectory(dirname(report.workDirectory));
  ensureProjectDirectory(report.workDirectory);
  for (const { action, path, role } of report.roleInstructions) {
    if (action === "create") {
      mkdirSync(dirname(path), { mode: 0o755, recursive: true });
      ensureProjectDirectory(dirname(path));
      writeDurable(path, placeholderInstructions(role), { exclusive: true, mode: 0o644 });
    }
  }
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
    assertNoAlternateWorkspaceState(join(repo, LEGACY_STATE_DIR));
    assertStateIgnored(git, repo);
    const varDir = join(repo, STATE_DIR_NAME);
    const requested = proposedConfig(values, configured?.project.id ?? basename(repo));
    checkInit(configured, requested);
    scaffoldPlan(git, io.entry, repo, configured ?? requested.config);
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
        const project = existing ?? requested.config;
        if (existing === undefined) {
          writeJsonDurable(configFile, requested.source, { exclusive: true, mode: 0o644 });
        }
        const layout = loadLayout(repo);
        const registry = current ?? createRegistry(systemClock, layout, seed(project));
        const scaffold = applyScaffold(git, io.entry, repo, project);
        io.out(
          jsonLine({
            app: project.project.id,
            configFile,
            defaultRole: project.apps[project.project.id]!.defaultRole,
            duplicate: existing !== undefined && registryExists,
            registryFile: layout.registryFile,
            revision: registry.revision,
            roles: project.project.roles,
            scaffold,
          }),
        );
        return EXIT_OK;
      },
      { timeoutSeconds: 30 },
    );
  } catch (error) {
    return fail(io, error, (error) => usage(io, "init", INIT_OPTIONS, error));
  }
};
