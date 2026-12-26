// `init` of a workspace: the apps that its PATHs add, and the managed section of each checkout.
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { command } from "../../core/cli/command.ts";
import { EXIT_OK, type Io, print } from "../../core/cli/io.ts";
import {
  CONFIG_FILE_NAME,
  type Layout,
  loadLayout,
  projectSettings,
  readConfig,
  STATE_DIR_NAME,
  validateConfig,
} from "../../core/configuration/layout.ts";
import { readJson, writeDurable, writeJsonDurable } from "../../core/files/durable.ts";
import type { GitRunner } from "../../core/git.ts";
import { type Json, ValidationError } from "../../core/validate.ts";
import { readRegistry } from "../../registry/store.ts";
import { withoutSession } from "../../store/sessions/identity.ts";
import { ReasonedStoreError } from "../../store/types.ts";
import { Usage, type Values } from "../args.ts";
import { addCrew } from "../crewAdd.ts";
import { storeContext } from "../store/context.ts";
import { optionProblem, planApps } from "./apps.ts";
import { type File, initWorkspaceText, type Kit } from "./initText.ts";
import { workspaceFolders } from "./instructions.ts";
import { type InitPorts, pinning } from "./pin.ts";
import {
  appCheckout,
  applyInstructions,
  assertNoRegistry,
  assertStateIgnored,
  CONFIG_CHANGED,
  crewInstructionsPlan,
  ignore,
  instructionsPlan,
  regularFile,
  withInitLock,
  writeCrewInstructions,
} from "./scaffold.ts";

/**
 * The plans of a workspace's sections, one per folder, and the apps whose checkout cannot be read.
 */
function workspacePlans(
  git: GitRunner,
  entry: string | undefined,
  layout: Pick<Layout, "config" | "root">,
) {
  const { folders, unavailable } = workspaceFolders(git, layout);
  return {
    plans: folders.map(({ apps, folder, scope }) => ({
      apps,
      plan: instructionsPlan(git, entry, folder, scope),
    })),
    unavailable,
  };
}

/** The managed sections of a workspace, written, and its report. `details` are what PATHs changed. */
function finishWorkspace(
  io: Io,
  git: GitRunner,
  layout: Layout,
  details: {
    readonly changes: ReturnType<typeof planApps>["changes"];
    readonly duplicate: boolean;
    readonly files: readonly File[];
    readonly kit: Kit | null;
    readonly next: readonly string[];
  },
): number {
  const { plans, unavailable } = workspacePlans(git, io.entry, layout);
  for (const { plan } of plans) {
    applyInstructions(git, plan);
  }
  print(
    io,
    {
      apps: Object.keys(layout.config.apps),
      configFile: layout.configFile,
      ...details,
      instructions: plans.map(({ apps, plan }) => ({
        ...plan.instructions,
        apps,
        localExclude: plan.localExclude,
      })),
      registryFile: layout.registryFile,
      revision: readRegistry(layout).revision,
      unavailable,
    },
    initWorkspaceText,
  );
  return EXIT_OK;
}

/**
 * `init` on a workspace of several apps: the configuration stays as it is, and the root and each
 * app checkout get the managed section under the rules of a standalone root's.
 */
export function initWorkspace(io: Io, git: GitRunner, repo: string, ports: InitPorts): number {
  assertStateIgnored(git, repo);
  const planned = loadLayout(repo);
  workspacePlans(git, io.entry, planned);
  const { at, kit } = pinning(io, git, repo, planned.config.launch, ports)();
  return withInitLock(repo, () => {
    const layout = loadLayout(repo);
    if (projectSettings(layout) !== undefined) {
      throw new ReasonedStoreError("init-config-conflict", CONFIG_CHANGED);
    }
    readRegistry(layout);
    const details = { changes: [], duplicate: true, files: [], kit, next: [] };
    return finishWorkspace(at, git, layout, details);
  });
}

/** The planned apps and configuration of `init PATH...`, validated. */
function planWorkspace(
  repo: string,
  configFile: string,
  directories: readonly string[],
  values: Values,
) {
  const config = regularFile(configFile) ? readConfig(configFile) : undefined;
  const raw = config === undefined ? { apps: {}, schema: 3 } : (readJson(configFile) as Json);
  const plan = planApps(repo, { config, raw }, directories, values);
  const next = { ...raw, apps: plan.apps, ...(raw.launch === undefined ? { launch: {} } : {}) };
  try {
    const complete = validateConfig({ ...next, apps: plan.complete }, configFile);
    return { ...plan, before: raw, complete, config, next };
  } catch (error) {
    if (error instanceof ValidationError) {
      const app = plan.changes[0]!.app;
      throw new Usage(error.issues.map((issue) => optionProblem(issue, app, values)).join("; "));
    }
    throw error;
  }
}

/**
 * `init PATH...`: add the app of each checkout to the workspace at `repo`, whose configuration gets
 * the `launch` key, and give the only one the crews of `--crew`.
 */
export async function initApps(
  io: Io,
  git: GitRunner,
  repo: string,
  paths: readonly string[],
  values: Values,
  ports: InitPorts,
): Promise<number> {
  const directories = [...new Set(paths.map((path) => appCheckout(git, resolve(io.cwd, path))))];
  if (directories.length > 1 && Object.keys(values).length > 0) {
    throw new Usage("--app, --crew, --name and --short need a single PATH");
  }
  const configFile = join(repo, CONFIG_FILE_NAME);
  const plan = planWorkspace(repo, configFile, directories, values);
  const { before, changes, complete, config, crewsToAdd, next } = plan;
  if (config === undefined) {
    assertNoRegistry(join(repo, STATE_DIR_NAME));
  } else {
    readRegistry(loadLayout(repo));
  }
  workspacePlans(git, io.entry, { config: complete, root: repo });
  const { at, kit } = pinning(io, git, repo, config?.launch ?? "wanted", ports)();
  const files = ignore(git, repo, `${STATE_DIR_NAME}/`, "/.*-kit/");
  assertStateIgnored(git, repo);

  const written = JSON.stringify(before) !== JSON.stringify(next);
  const duplicate = !written && crewsToAdd.length === 0;
  return withInitLock(repo, async () => {
    if (
      regularFile(configFile) !== (config !== undefined) ||
      (config !== undefined && JSON.stringify(readJson(configFile)) !== JSON.stringify(before))
    ) {
      throw new ReasonedStoreError("init-config-conflict", CONFIG_CHANGED);
    }
    if (written) {
      const fresh = config === undefined;
      const mode = fresh ? 0o644 : lstatSync(configFile).mode & 0o777;
      writeJsonDurable(configFile, next, { exclusive: fresh, mode });
    }
    if (!duplicate) {
      files.push({ action: config === undefined ? "create" : "update", path: configFile });
    }
    for (const { action, path } of changes) {
      const work = join(path, "docs", "work");
      if (action === "added" && !existsSync(work)) {
        mkdirSync(work, { recursive: true });
        writeDurable(join(work, ".gitkeep"), "", { mode: 0o644 });
        files.push({ action: "create", path: join(work, ".gitkeep") });
      }
    }
    // As the operator: the caller may be a session of another crew.
    const operator = { ...at, env: withoutSession(io.env) };
    for (const crew of crewsToAdd) {
      // Each add changes the configuration that the next one reads.
      // eslint-disable-next-line no-await-in-loop
      const { workFiles } = await addCrew(storeContext(operator, repo), crew);
      files.push(...workFiles.map(({ path }) => ({ action: "update", path })));
    }
    const layout = loadLayout(repo);
    const crews = changes.flatMap(({ app }) => layout.config.apps[app]!.crews);
    const instructions = crewInstructionsPlan(repo, layout.config, crews);
    writeCrewInstructions(instructions);
    files.push(...instructions.filter(({ action }) => action === "create"));
    return finishWorkspace(at, git, layout, {
      changes,
      duplicate,
      files,
      kit,
      next: [
        command(at.entry, repo, "check"),
        ...(duplicate ? [] : [command(at.entry, repo, "crew start --harness HARNESS")]),
      ],
    });
  });
}
