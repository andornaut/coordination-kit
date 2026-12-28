// `init`: make the repository a workspace with itself as the first project, or refresh a workspace.
// Every refusal comes before the first write, and a repeat changes only what is missing.
import { join } from "node:path";

import { command } from "../../core/cli/command.ts";
import { EXIT_OK, type Handler, type Io, print } from "../../core/cli/io.ts";
import { VERSION } from "../../core/cli/version.ts";
import { rememberWorkspace, withProjectNames } from "../../core/configuration/findWorkspace.ts";
import {
  CONFIG_FILE_NAME,
  loadLayout,
  readConfig,
  type SingleProjectSettings,
  singleProjectSettings,
  STATE_DIR_NAME,
  validateConfig,
} from "../../core/configuration/layout.ts";
import { workspaceOf } from "../../core/configuration/workspaceLink.ts";
import { removeStaleTemps, writeDurable } from "../../core/files/durable.ts";
import { type GitRunner, systemGit } from "../../core/git.ts";
import { ValidationError } from "../../core/validate.ts";
import { readRegistry } from "../../registry/store.ts";
import { ReasonedStoreError, StoreError } from "../../store/types.ts";
import {
  fail,
  parseOptions,
  refuseBlankValues,
  systemClock,
  text,
  Usage,
  type Values,
} from "../args.ts";
import { configText } from "../configEdit.ts";
import { refuseTakenProjects } from "../namedWorkspace.ts";
import { applyCheckout, checkoutPlan } from "./checkouts.ts";
import { initText, writtenPaths } from "./initText.ts";
import { type InitPorts, lastingEntry, npmInstall, pinning } from "./pin.ts";
import { directoryId, optionConflicts, optionProblem, shortName } from "./projects.ts";
import {
  assertNoRegistry,
  CONFIG_CHANGED,
  ensureWorkFolder,
  primaryCheckout,
  regularFile,
  roleInstructionsPlan,
  withInitLock,
  workFolder,
  writeRoleInstructions,
} from "./scaffold.ts";
import { initWorkspace } from "./workspace.ts";

export const INIT_OPTIONS = {
  name: { type: "string" },
  project: { type: "string" },
  role: { multiple: true, type: "string" },
  short: { type: "string" },
} as const;

function proposedConfig(values: Values, directory: string, existing?: SingleProjectSettings) {
  const id = text(values, "project") ?? existing?.project.id ?? directoryId(directory);
  const name = text(values, "name");
  const short = text(values, "short") ?? shortName(id, new Set(), []);
  try {
    // Several roles name the first as the default role `msg send --to PROJECT` and `session join
    // PROJECT` use, and keep their instructions in the default instructions root `docs/roles`.
    const roles = values.role as string[] | undefined;
    const project = {
      path: ".",
      ...(name === undefined ? {} : { name }),
      ...(short === id ? {} : { short }),
      ...(roles === undefined ? {} : { defaultRole: roles[0], roles }),
    };
    const source = {
      projects: { [id]: project },
      schema: 4,
    };
    const config = singleProjectSettings({ config: validateConfig(source) })!;
    return { config, source, values };
  } catch (error) {
    if (error instanceof ValidationError) {
      throw new Usage(error.issues.map((issue) => optionProblem(issue, id, values)).join("; "));
    }
    throw error;
  }
}

/** The existing configuration of a single-project root, or `workspace` for one of several projects. */
function existingConfig(path: string): SingleProjectSettings | "workspace" | undefined {
  if (!regularFile(path)) {
    return undefined;
  }
  return singleProjectSettings({ config: readConfig(path) }) ?? "workspace";
}

function checkInit(
  config: SingleProjectSettings | undefined,
  { values }: ReturnType<typeof proposedConfig>,
): SingleProjectSettings | undefined {
  const id = config?.project.id;
  const conflicts = id === undefined ? [] : optionConflicts(id, config!.projects[id]!, values);
  if (conflicts.length > 0) {
    throw new ReasonedStoreError("init-config-conflict", conflicts.join("; "));
  }
  return config;
}

function scaffoldPlan(
  git: GitRunner,
  entry: string | undefined,
  repo: string,
  config: SingleProjectSettings,
) {
  const plan = checkoutPlan(git, repo, repo);
  const work = workFolder(repo);
  return {
    plan,
    report: {
      createWorkDirectory: work.missing,
      localExclude: plan.localExclude,
      next: [
        command(entry, repo, "check"),
        command(entry, repo, "session start --harness HARNESS"),
      ],
      roleInstructions: roleInstructionsPlan(repo, config, config.project.roles),
      workDirectory: work.folder,
    },
    work,
  };
}

function applyScaffold(
  git: GitRunner,
  entry: string | undefined,
  repo: string,
  config: SingleProjectSettings,
) {
  const { plan, report, work } = scaffoldPlan(git, entry, repo, config);
  ensureWorkFolder(work);
  writeRoleInstructions(report.roleInstructions);
  applyCheckout(plan);
  return {
    commit: [...(work.keepMissing ? [work.keep] : []), ...writtenPaths(report.roleInstructions)],
    report,
  };
}

/** `init` of the repository as the one project of its root. */
function initProject(
  io: Io,
  git: GitRunner,
  repo: string,
  values: Values,
  configured: SingleProjectSettings | undefined,
  ports: InitPorts,
): number {
  const configFile = join(repo, CONFIG_FILE_NAME);
  const requested = proposedConfig(values, repo, configured);
  checkInit(configured, requested);
  scaffoldPlan(git, io.entry, repo, configured ?? requested.config);
  const refuseTaken = () =>
    refuseTakenProjects([requested.config.project.id], [repo], "choose an ID with --project ID");
  if (configured === undefined) {
    refuseTaken();
  }
  // Refuse known conflicts before creating the lock. The call under it re-reads pin state.
  pinning(io, git, repo, ports);
  return withInitLock(repo, (varDir) => {
    const found = existingConfig(configFile);
    if (found === "workspace") {
      throw new ReasonedStoreError("init-config-conflict", CONFIG_CHANGED);
    }
    const existing = checkInit(found, requested);
    regularFile(join(varDir, "registry.json"));
    regularFile(join(varDir, "registry.lock"));
    if (existing === undefined) {
      assertNoRegistry(varDir);
    }
    const kit = pinning(io, git, repo, ports)();
    const config = existing ?? requested.config;
    removeStaleTemps(systemClock().getTime(), configFile);
    if (existing === undefined) {
      withProjectNames(() => {
        refuseTaken();
        writeDurable(configFile, configText(requested.source), { exclusive: true, mode: 0o644 });
        rememberWorkspace(repo);
      });
    }
    const layout = loadLayout(repo);
    const registry = readRegistry(layout);
    const entry = lastingEntry(repo, io.entry);
    const { commit, report } = applyScaffold(git, entry, repo, config);
    print(
      io,
      {
        commit: [
          ...writtenPaths(kit?.files ?? []),
          ...(existing === undefined ? [configFile] : []),
          ...commit,
        ],
        configFile,
        defaultRole: config.projects[config.project.id]!.defaultRole,
        duplicate: existing !== undefined,
        join: command(entry, repo, `session join ${config.project.id}`),
        kit,
        project: config.project.id,
        registryFile: layout.registryFile,
        revision: registry.revision,
        roles: config.project.roles,
        scaffold: report,
        schema: 2,
      },
      initText,
    );
    return EXIT_OK;
  });
}

/** `init` with `ports`. */
export const initWith =
  (ports: InitPorts): Handler =>
  (io, root, args) => {
    try {
      const { values } = parseOptions(INIT_OPTIONS, args);
      refuseBlankValues(values);
      const git = systemGit(io.env);
      const repo = primaryCheckout(git, root, "run init at the top of the primary checkout");
      const configured = existingConfig(join(repo, CONFIG_FILE_NAME));
      if (git(repo, ["ls-files", "--", STATE_DIR_NAME]) !== "") {
        throw new StoreError("state-dir-tracked");
      }
      const owner = workspaceOf(repo);
      if (owner !== null && owner !== repo) {
        throw new ReasonedStoreError(
          "project-root-conflict",
          "the checkout belongs to another workspace: run project remove PROJECT there first",
        );
      }
      if (configured !== "workspace") {
        return initProject(io, git, repo, values, configured, ports);
      }
      // The options are those of the first project of a new workspace.
      if (Object.keys(values).length > 0) {
        throw new StoreError("init-options-unsupported");
      }
      return initWorkspace(io, git, repo, ports);
    } catch (error) {
      return fail(io, error, "init");
    }
  };

export const init = initWith({ install: npmInstall, launch: {}, version: VERSION });
