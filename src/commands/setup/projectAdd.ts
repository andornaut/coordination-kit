// `project add PATH...`: add the project of each checkout to this root. It writes the files of the
// new projects first and coordination-kit.json last, so a rerun finishes an interrupted add. The
// operator or a session of the project at `.` may add. With `--move` it brings over the projects
// that another workspace has; see move.ts.
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

import { command } from "../../core/cli/command.ts";
import type { Handler } from "../../core/cli/io.ts";
import { textOf } from "../../core/cli/text.ts";
import { validateConfig, type WorkspaceConfig } from "../../core/configuration/config.ts";
import { type Layout, loadLayout } from "../../core/configuration/layout.ts";
import { repositoryTop, workspaceOf } from "../../core/configuration/workspaceLink.ts";
import { writeDurable } from "../../core/files/durable.ts";
import { type GitRunner, systemGit } from "../../core/git.ts";
import { type Json, ValidationError } from "../../core/validate.ts";
import { writtenRegistry } from "../../registry/store.ts";
import type { StoreServiceContext } from "../../store/context.ts";
import { callerIn, rootCaller } from "../../store/sessions/identity.ts";
import { Usage, type Values } from "../args.ts";
import { withUnchangedConfig, writeConfig } from "../configEdit.ts";
import { interruptedMove, type MoveOutput, moveProjects, projectsAt } from "../move.ts";
import { moveText } from "../sessionText.ts";
import { storeVerb } from "../store/context.ts";
import { workspaceLayout } from "../store/messages.ts";
import { INIT_OPTIONS } from "./init.ts";
import { type File, fileLine, nextLines } from "./initText.ts";
import { lastingEntry } from "./pin.ts";
import { type AddedProject, optionProblem, planProjects } from "./projects.ts";
import {
  applyInstructions,
  assertIgnored,
  projectCheckout,
  roleInstructionsPlan,
  writeRoleInstructions,
} from "./scaffold.ts";
import { workspacePlans } from "./workspace.ts";

export const PROJECT_ADD_OPTIONS = {
  ...INIT_OPTIONS,
  move: { type: "boolean" },
  workspace: { type: "string" },
} as const;

interface ProjectAddOutput {
  readonly schema: 1;
  readonly projects: readonly AddedProject[];
  readonly config: string;
  /** Whether the workspace had every project already, so that nothing changed. */
  readonly duplicate: boolean;
  /** What it did with each file outside the configuration that it wrote or that Git tracks. */
  readonly files: readonly File[];
  /** What came over from another workspace, else null. */
  readonly moved: MoveOutput | null;
  readonly next: readonly string[];
}

/** The configuration `next` as it reads, or the usage error of the option behind an issue. */
function validated(next: Json, project: string, values: Values): WorkspaceConfig {
  try {
    return validateConfig(next);
  } catch (error) {
    if (error instanceof ValidationError) {
      throw new Usage(
        error.issues.map((issue) => optionProblem(issue, project, values)).join("; "),
      );
    }
    throw error;
  }
}

/**
 * Plan the files of the projects `added` to the root `root`, which refuses, and return their
 * writer.
 */
function planFiles(
  git: GitRunner,
  entry: string | undefined,
  { config, root }: { config: WorkspaceConfig; root: string },
  added: readonly AddedProject[],
): () => File[] {
  const work = added
    .map(({ path }) => join(path, "docs", "work"))
    .filter((path) => !existsSync(path));
  const roles = added.flatMap(({ project }) => config.projects[project]!.roles);
  const instructions = roleInstructionsPlan(root, config, roles);
  const { plans } = workspacePlans(git, entry, { config, root });
  return () => {
    for (const path of work) {
      mkdirSync(path, { recursive: true });
      writeDurable(join(path, ".gitkeep"), "", { mode: 0o644 });
    }
    writeRoleInstructions(instructions);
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

/** Apply `project add PATH...`. */
function addProjects(
  context: StoreServiceContext & { readonly cwd: string },
  values: Values,
  paths: readonly string[],
): ProjectAddOutput {
  const { cwd, env, layout } = context;
  const git = systemGit(env);
  const root = realpathSync(layout.root);
  rootCaller(layout, callerIn(writtenRegistry(layout), env, layout));
  const directories = [...new Set(paths.map((path) => projectCheckout(git, resolve(cwd, path))))];
  if (directories.length > 1 && Object.keys(values).length > 0) {
    throw new Usage("--project, --role, --name and --short need a single PATH");
  }
  assertIgnored(git, root, false);
  const before = readFileSync(layout.configFile);
  const raw = JSON.parse(before.toString("utf8")) as Json;
  const { projects, results } = planProjects(
    root,
    { config: layout.config, raw },
    directories,
    values,
  );
  const added = results.filter(({ duplicate }) => !duplicate);
  const report = { config: resolve(layout.configFile), projects: results, schema: 1 as const };
  if (added.length === 0) {
    return { ...report, duplicate: true, files: [], moved: null, next: [] };
  }
  const next = { ...raw, projects };
  const config = validated(next, added[0]!.project, values);
  const entry = lastingEntry(root, context.entry);
  const write = planFiles(git, entry, { config, root }, added);
  const files = withUnchangedConfig(layout, before, () => {
    const written = write();
    writeConfig(layout, next);
    return written;
  });
  const names = added.map(({ project }) => project).join(" ");
  return {
    ...report,
    duplicate: false,
    files,
    moved: null,
    next: [
      command(entry, root, "check"),
      command(entry, root, `session start ${names} --harness HARNESS`),
    ],
  };
}

/** The one workspace other than `root` that has some of `checkouts`, or null. */
function otherWorkspace(root: string, checkouts: readonly string[]): string | null {
  const owners = new Set(checkouts.map(workspaceOf).filter((owner) => owner !== null));
  owners.delete(root);
  if (owners.size > 1) {
    throw new Usage(`the PATHs are in ${[...owners].join(" and ")}: move those of one at a time`);
  }
  return [...owners][0] ?? null;
}

/**
 * Apply `project add PATH... --move`, which also adds the checkouts that no workspace has, or
 * `project add --move --workspace PATH`, which brings over every project of that workspace.
 */
async function bringProjects(
  context: StoreServiceContext & { readonly cwd: string },
  { move, workspace, ...options }: Values,
  paths: readonly string[],
): Promise<ProjectAddOutput> {
  const { cwd, env, layout } = context;
  if (move !== true) {
    throw new Usage("--workspace needs --move");
  }
  if ((paths.length === 0) === (workspace === undefined)) {
    throw new Usage("--move needs PATH... or --workspace PATH");
  }
  if (Object.keys(options).length > 0) {
    throw new Usage(
      "a project moves with its ID, names and roles: omit --project, --role, --name and --short",
    );
  }
  const git = systemGit(env);
  const root = realpathSync(layout.root);
  assertIgnored(git, root, false);
  const entry = lastingEntry(root, context.entry);
  const target = { ...context, ...(entry === undefined ? {} : { entry }) };
  const moving = (source: Layout, projects: readonly string[]) =>
    moveProjects(target, source, projects);
  const report = (moved: MoveOutput): ProjectAddOutput => ({
    config: resolve(layout.configFile),
    duplicate: false,
    files: [],
    moved,
    next: moved.next,
    projects: moved.projects.map((project) => ({ ...project, duplicate: false })),
    schema: 1,
  });
  if (workspace !== undefined) {
    return report(await moving(workspaceLayout(env, resolve(cwd, workspace as string)), []));
  }
  const checkouts = [...new Set(paths.map((path) => projectCheckout(git, resolve(cwd, path))))];
  const interrupted = await interruptedMove(target, checkouts);
  const other = interrupted === undefined ? otherWorkspace(root, checkouts) : null;
  let moved: MoveOutput | null = null;
  if (interrupted !== undefined) {
    moved = await moving(interrupted.source, interrupted.projects);
  } else if (other !== null) {
    const source = loadLayout(other);
    moved = await moving(source, projectsAt(other, source.config.projects, checkouts));
  }
  if (moved === null) {
    return addProjects(context, {}, paths);
  }
  const brought = report(moved);
  const rest = checkouts.filter(
    (path) =>
      !moved.projects.some(({ path: project }) => repositoryTop(realpathSync(project)) === path),
  );
  if (rest.length === 0) {
    return brought;
  }
  const added = addProjects({ ...context, layout: loadLayout(root) }, {}, rest);
  return {
    ...added,
    duplicate: false,
    moved,
    next: [...moved.next, ...added.next],
    projects: [...brought.projects, ...added.projects],
  };
}

function projectAddText(result: ProjectAddOutput): string {
  const { moved, projects } = result;
  if (moved === null) {
    return addedText(result);
  }
  const rest = projects.filter(
    ({ project }) => !moved.projects.some((other) => other.project === project),
  );
  return (
    moveText(moved) +
    (rest.length === 0
      ? ""
      : addedText({
          ...result,
          duplicate: rest.every(({ duplicate }) => duplicate),
          projects: rest,
        }))
  );
}

const addedText = ({
  config,
  duplicate: unchanged,
  files,
  next,
  projects,
}: ProjectAddOutput): string =>
  textOf([
    ...projects.map(({ duplicate, path, project }) =>
      duplicate
        ? `Project ${project}, ${path}, is in this workspace already`
        : `Added project ${project}, ${path}`,
    ),
    ...files.map(fileLine),
    ...(unchanged ? [] : [`Next: commit ${config}, then run:`, ...nextLines(next)]),
  ]);

export const projectAdd: Handler = storeVerb(
  "project add",
  PROJECT_ADD_OPTIONS,
  (context, values, paths) => {
    if (values.move !== undefined || values.workspace !== undefined) {
      return bringProjects(context, values, paths);
    }
    if (paths.length === 0) {
      throw new Usage("PATH is required");
    }
    return addProjects(context, values, paths);
  },
  projectAddText,
  ["[PATH...]"],
);
