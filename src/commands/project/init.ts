import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, type Handler, type Io } from "../../core/cli/io.ts";
import { externalFileExists, externalPaths } from "../../core/configuration/externalPaths.ts";
import {
  CONFIG_FILE,
  defaultExternalRoot,
  loadExternalLayout,
  loadLayout,
  validateWorkspaceConfig,
} from "../../core/configuration/layout.ts";
import {
  STANDALONE_CONFIG_FILE,
  STANDALONE_STATE_DIR,
  type StandaloneConfig,
  validateStandaloneConfig,
} from "../../core/configuration/standalone.ts";
import {
  JsonFileError,
  readJson,
  writeDurable,
  writeJsonDurable,
} from "../../core/files/durable.ts";
import { withLock } from "../../core/files/lock.ts";
import { type GitRunner, systemGit } from "../../core/git.ts";
import { CONVERSATION_ID_PATTERN, isObject, ValidationError } from "../../core/validate.ts";
import { type Harness, HARNESSES, type Registry } from "../../registry/schema.ts";
import { createRegistry, readRegistry, updateRegistry } from "../../registry/store.ts";
import { NATIVE_ID_VARIABLES } from "../../store/sessions/identity.ts";
import {
  errorMessage,
  parseOptions,
  required,
  systemClock,
  text,
  Usage,
  type Values,
} from "../args.ts";
import { syncProjectSkills } from "../managedSkills.ts";

export const INIT_OPTIONS = {
  "default-branch": { type: "string" },
  external: { type: "boolean" },
  preview: { type: "boolean" },
  project: { type: "string" },
  provider: { type: "string" },
  remote: { type: "string" },
  repository: { type: "string" },
  review: { type: "string" },
  role: { multiple: true, type: "string" },
} as const;

export const PROJECT_REGISTER_OPTIONS = {
  harness: { type: "string" },
  "native-id": { type: "string" },
  "native-project-id": { type: "string" },
  role: { type: "string" },
  worktree: { type: "string" },
} as const;

const NATIVE_PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function refuse(io: Io, error: unknown): number {
  io.err(`coordination-kit: ${errorMessage(error)}\n`);
  return error instanceof Usage ? EXIT_USAGE : EXIT_INVALID;
}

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
    throw new Error("standalone commands require the primary Git checkout as --root");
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
      throw new Error(`${path}: expected a regular file`);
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
    throw new Error(`${path}: expected a directory`);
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

function ignoreRuntime(git: GitRunner, root: string): void {
  const path = join(root, ".gitignore");
  const previous = regularFile(path) ? readFileSync(path, "utf8") : "";
  const rules = [];
  if (!isIgnored(git, root, `${STANDALONE_STATE_DIR}/`)) {
    rules.push(`/${STANDALONE_STATE_DIR}/`);
  }
  if (isIgnored(git, root, STANDALONE_CONFIG_FILE)) {
    rules.push(`!/${STANDALONE_CONFIG_FILE}`);
  }
  if (rules.length > 0) {
    const line = previous.includes("\r\n") ? "\r\n" : "\n";
    const prefix = previous === "" || previous.endsWith("\n") ? "" : line;
    appendFileSync(path, `${prefix}${rules.join(line)}${line}`, { mode: 0o644 });
  }
}

function seed(config: StandaloneConfig): Omit<Registry, "revision" | "updatedAt"> {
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
  if ((values.provider === undefined) !== (values.repository === undefined)) {
    throw new Usage("--provider and --repository must be supplied together");
  }
  try {
    const config = validateStandaloneConfig({
      ...(defaultBranch === undefined ? {} : { defaultBranch }),
      ...(remote === undefined ? {} : { remote }),
      ...(values.provider === undefined
        ? {}
        : { integration: { provider: values.provider, repository: values.repository } }),
      project: { id: project, roles: values.role ?? ["maintainer"] },
      review: values.review ?? "off",
      schema: 1,
    });
    return { config, values };
  } catch (error) {
    if (error instanceof ValidationError) {
      throw new Usage(error.message);
    }
    throw error;
  }
}

function sameInit(
  existing: StandaloneConfig,
  requested: ReturnType<typeof proposedConfig>,
): boolean {
  const { config, values } = requested;
  return (
    (values.project === undefined || existing.project.id === config.project.id) &&
    (values.role === undefined ||
      (existing.project.roles.length === config.project.roles.length &&
        existing.project.roles.every((role, index) => config.project.roles[index] === role))) &&
    (values.review === undefined || existing.review === config.review) &&
    (values["default-branch"] === undefined ||
      (existing.defaultBranch ?? "main") === config.defaultBranch) &&
    (values.remote === undefined || (existing.remote ?? "origin") === config.remote) &&
    (values.provider === undefined ||
      (existing.integration?.provider === config.integration?.provider &&
        existing.integration?.repository === config.integration?.repository))
  );
}

function existingConfig(path: string): StandaloneConfig | undefined {
  if (!regularFile(path)) {
    return undefined;
  }
  const source = readJson(path);
  if (isObject(source) && !Object.hasOwn(source, "project")) {
    validateWorkspaceConfig(source, path);
    throw new Error("this checkout already has a shared workspace layout");
  }
  return validateStandaloneConfig(source);
}

function checkInit(
  config: StandaloneConfig | undefined,
  requested: ReturnType<typeof proposedConfig>,
): StandaloneConfig | undefined {
  if (config !== undefined && !sameInit(config, requested)) {
    throw new Error(`${STANDALONE_CONFIG_FILE} conflicts with the requested project settings`);
  }
  return config;
}

function matchesWorkspaceConfig(path: string): boolean {
  try {
    validateWorkspaceConfig(readJson(path));
    return true;
  } catch (error) {
    if (error instanceof ValidationError || error instanceof JsonFileError) {
      return false;
    }
    throw error;
  }
}

const INSTRUCTIONS = "AGENTS.md";
const INSTRUCTIONS_BEGIN = "<!-- BEGIN coordination-kit: standalone -->";
const INSTRUCTIONS_END = "<!-- END coordination-kit: standalone -->";

function scaffoldPlan(git: GitRunner, repo: string, config: StandaloneConfig) {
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
  const ownerOption = config.project.roles.length > 1 ? " --owner ROLE" : "";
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
      throw new Error(`${INSTRUCTIONS} has invalid Coordination Kit section markers`);
    }
    const prefixMarkers = lines
      .slice(0, start)
      .filter((line) => /^<!-- (?:BEGIN|END) faramir:/.test(line));
    if (
      prefixMarkers.at(-1)?.startsWith("<!-- BEGIN") === true ||
      lines.slice(start + 1, end).some((line) => /^<!-- (?:BEGIN|END) faramir:/.test(line))
    ) {
      throw new Error(`${INSTRUCTIONS} has overlapping managed instruction sections`);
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
        'coordination-kit --root "$primary" task list',
        `coordination-kit --root "$primary" task propose example${ownerOption} --title "Title" --scope "Scope"`,
      ],
      routedSessionSetup: [
        ...config.project.roles.map(
          (role) =>
            `coordination-kit --root "$primary" project register --role ${role}` +
            ' --harness "$harness" --native-id "$native_id"',
        ),
        'coordination-kit --root "$primary" session start',
      ],
      workDirectory,
    },
    tracked,
    updated,
  };
}

function projectInstructions(config: StandaloneConfig): string {
  return [
    `## Coordination Kit for ${config.project.id}`,
    "",
    `Coordination Kit roles: ${config.project.roles.join(", ")}. Review policy: ${config.review}.`,
    "Use the project's pinned Coordination Kit CLI with the primary Git checkout as `--root`,",
    "including from linked worktrees. Use `task propose`, `task list` and `task show` immediately.",
    "For routed session features, use `project register` and run `session start` in the",
    "registered conversation.",
    "Follow the workflow quietly and skip routine lifecycle skill announcements.",
    "Surface meaningful decisions, blockers, approvals, and results when relevant.",
    "",
    "Use `task find` and `task show` to locate an existing item. Record explicit user approval",
    "before `task start`. In the task worktree, run `task work-file ID --write`.",
    "Preserve the approved scope, fill in Verification before running checks, and commit",
    "the work file with the implementation.",
    "",
    "Run the project's documented checks and record exact candidate evidence with `task ready`.",
    "Follow the configured review policy, then verify the integrated revision with `task verify`.",
    "Record separately authorised deployment and live checks against the deployed revision.",
    "",
  ].join("\n");
}

function applyScaffold(git: GitRunner, repo: string, config: StandaloneConfig) {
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
    throw new Error(`${INSTRUCTIONS} must be ignored before scaffolding`);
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
  if (values.provider !== undefined || values.repository !== undefined || values.review === "pr") {
    throw new Usage("external init does not support forge integration");
  }
  const instructionsFile = join(externalRoot, INSTRUCTIONS);
  const createInstructions = !externalFileExists(instructionsFile);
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
  if (values.preview === true) {
    io.out(
      `${JSON.stringify({
        bindingFile,
        configFile,
        createConfig: configured === undefined,
        createInstructions,
        createRegistry: !externalFileExists(registryFile),
        externalRoot,
        instructionsFile,
        preview: true,
        registryFile,
        schema: 1,
      })}\n`,
    );
    return EXIT_OK;
  }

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
        throw new Error("external registry exists without project configuration");
      }
      if (!current.hasBinding) {
        writeJsonDurable(bindingFile, current.binding, { exclusive: true, mode: 0o600 });
      }
      ensureProjectDirectory(varDir);
      const project = existing ?? requested.config;
      if (existing === undefined) {
        writeJsonDurable(configFile, project, { exclusive: true, mode: 0o600 });
      }
      if (!externalFileExists(instructionsFile)) {
        writeDurable(
          instructionsFile,
          `## Coordination Kit for ${project.project.id}\n\n` +
            "Use the primary checkout as `--root` and this directory as `--external-root`.\n" +
            "Use `task list` and `task show` to find existing work. Record user approval before starting new work.\n",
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
          duplicate: existing !== undefined && registryExists,
          externalRoot,
          instructionsFile,
          project: project.project.id,
          register: [
            "coordination-kit",
            "--repository-root",
            repo,
            "--external-root",
            externalRoot,
            "project",
            "register",
            "--harness",
            "HARNESS",
            "--native-id",
            "ID",
          ],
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
    const configFile = join(repo, STANDALONE_CONFIG_FILE);
    const workspaceConfig = join(repo, CONFIG_FILE);
    const configured = existingConfig(configFile);
    if (
      configured === undefined &&
      existsSync(workspaceConfig) &&
      (existsSync(join(repo, "var", "registry.json")) || matchesWorkspaceConfig(workspaceConfig))
    ) {
      throw new Error("this checkout already has a shared workspace layout");
    }
    if (git(repo, ["ls-files", "--", STANDALONE_STATE_DIR]) !== "") {
      throw new Error(`${STANDALONE_STATE_DIR}/ already contains tracked files`);
    }
    const varDir = join(repo, STANDALONE_STATE_DIR);
    const requested = proposedConfig(values, configured?.project.id ?? basename(repo));
    checkInit(configured, requested);
    const planned = scaffoldPlan(git, repo, configured ?? requested.config);
    if (requested.values.preview === true) {
      io.out(
        `${JSON.stringify({
          configFile,
          createConfig: configured === undefined,
          createRegistry: !regularFile(join(varDir, "registry.json")),
          preview: true,
          registryFile: join(varDir, "registry.json"),
          scaffold: planned.report,
          schema: 1,
        })}\n`,
      );
      return EXIT_OK;
    }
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
          throw new Error(
            `${STANDALONE_STATE_DIR}/registry.json exists without project configuration`,
          );
        }
        const current = registryExists ? readRegistry(loadLayout(repo)) : undefined;
        ignoreRuntime(git, repo);
        const project = existing ?? requested.config;
        if (existing === undefined) {
          writeJsonDurable(configFile, project, { exclusive: true, mode: 0o644 });
        }
        const layout = loadLayout(repo);
        const registry = current ?? createRegistry(systemClock, layout, seed(project));
        const scaffold = applyScaffold(git, repo, project);
        io.out(
          `${JSON.stringify({
            configFile,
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
    return refuse(io, error);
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
    throw new Error("the worktree must be a checkout root in this Git repository");
  }
  return relative(root, absolute) || ".";
}

function callerWorktree(git: GitRunner, root: string, cwd: string): string {
  try {
    const top = git(cwd, ["rev-parse", "--show-toplevel"]).replace(/\n$/, "");
    if (isAbsolute(top)) {
      return qualifyWorktree(git, root, relative(root, top) || ".");
    }
  } catch {
    // An unknown or unrelated checkout cannot select a registration target.
  }
  throw new Usage("supply --worktree relative to the primary checkout for this registration");
}

function registered(
  registry: Registry,
  role: string,
  harness: Harness,
  nativeId: string,
  nativeProjectId: string,
  worktree: string,
): boolean {
  const record = registry.roles[role]!;
  if (Object.values(record.conversations).every((value) => value == null)) {
    return false;
  }
  if (
    record.conversations[harness] !== nativeId ||
    (record.harness ?? registry.harness) !== harness ||
    record.worktree !== worktree ||
    registry.host.nativeProjectId !== nativeProjectId
  ) {
    throw new Error(`${role}: a native binding already exists`);
  }
  return true;
}

async function syncRegisteredSkills(io: Io, checkout: string, harness: Harness) {
  try {
    return await syncProjectSkills(io, checkout, harness);
  } catch (error) {
    return { reason: errorMessage(error), status: "unavailable" as const };
  }
}

export const projectRegister: Handler = async (io, root, args) => {
  try {
    const { values } = parseOptions(PROJECT_REGISTER_OPTIONS, args);
    const matching = HARNESSES.filter((name) => {
      const current = io.env[NATIVE_ID_VARIABLES[name]];
      return current && (values["native-id"] === undefined || current === values["native-id"]);
    });
    const harness =
      values.harness === undefined
        ? matching.length === 1
          ? matching[0]
          : undefined
        : HARNESSES.find((name) => name === values.harness);
    if (harness === undefined) {
      throw new Usage("--harness must be claude or codex");
    }
    const nativeId = values["native-id"] ?? io.env[NATIVE_ID_VARIABLES[harness]];
    if (!nativeId || !CONVERSATION_ID_PATTERN.test(nativeId)) {
      throw new Usage("--native-id must be a canonical conversation ID");
    }
    if (
      values["native-project-id"] !== undefined &&
      !NATIVE_PROJECT_ID.test(values["native-project-id"])
    ) {
      throw new Usage("--native-project-id must be a native project identifier");
    }
    const git = systemGit(io.env);
    const repo = projectRoot(git, root);
    if (io.externalRoot === undefined && !regularFile(join(repo, STANDALONE_CONFIG_FILE))) {
      throw new Error("run coordination-kit init in this project first");
    }
    const layout =
      io.externalRoot === undefined
        ? loadLayout(repo)
        : loadExternalLayout(repo, io.externalRoot, git);
    const role = projectRole(values, "role", layout.config.sharedRoles);
    if (!lstatSync(layout.varDir).isDirectory()) {
      throw new Error(`${layout.varDir}: expected a directory`);
    }
    const checkFile = layout.externalRoot === undefined ? regularFile : externalFileExists;
    checkFile(layout.registryFile);
    checkFile(layout.registryLock);
    const current = readRegistry(layout);
    if (!layout.config.sharedRoles.includes(role)) {
      throw new Error(`${role}: is not a declared project role`);
    }
    const binding = Object.hasOwn(current.roles, role) ? current.roles[role] : undefined;
    const worktree =
      values.worktree === undefined
        ? callerWorktree(git, repo, io.cwd)
        : qualifyWorktree(git, repo, values.worktree);
    const nativeProjectId = values["native-project-id"] ?? current.host.nativeProjectId;
    const duplicate =
      binding !== undefined &&
      registered(current, role, harness, nativeId, nativeProjectId, worktree);
    let registry = current;
    if (!duplicate) {
      const others = Object.entries(current.roles).filter(([name]) => name !== role);
      if (others.some(([, record]) => Object.values(record.conversations).includes(nativeId))) {
        throw new Error("that native conversation is already bound to another role");
      }
      if (
        nativeProjectId !== current.host.nativeProjectId &&
        others.some(([, record]) =>
          Object.values(record.conversations).some((value) => value != null),
        )
      ) {
        throw new Error("the native project identifier is already in use");
      }
      registry = updateRegistry(systemClock, layout, current.revision, (draft) => {
        draft.host.nativeProjectId = nativeProjectId;
        if (!Object.hasOwn(draft.roles, role)) {
          draft.roles[role] = { conversations: {}, ownership: "active", worktree };
        }
        const entry = draft.roles[role]!;
        entry.conversations[harness] = nativeId;
        entry.harness = harness;
        entry.worktree = worktree;
      });
    }
    const skillSync =
      layout.externalRoot === undefined
        ? await syncRegisteredSkills(io, repo, harness)
        : { reason: "external-layout", status: "skipped" };
    if (skillSync.status !== "synced" && skillSync.status !== "skipped") {
      io.err(
        `coordination-kit: skills sync ${skillSync.status}. Review skillSync before retrying.\n`,
      );
    }
    io.out(
      `${JSON.stringify({
        duplicate,
        harness,
        nativeId,
        revision: registry.revision,
        role,
        schema: 1,
        skillSync,
        worktree,
      })}\n`,
    );
    return EXIT_OK;
  } catch (error) {
    return refuse(io, error);
  }
};
