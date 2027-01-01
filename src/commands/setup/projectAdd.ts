// `project add PATH...`: add the project of each checkout to this root. It writes the files of the
// new projects first and coordination-kit.json last, so a rerun finishes an interrupted add. The
// operator or any session of the workspace may add. With `--move` or `--from`, for the operator or a session of
// the coordinator, it brings over the projects that another workspace has; see move.ts.
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";

import { command } from "../../core/cli/command.ts";
import type { Handler } from "../../core/cli/io.ts";
import { textOf } from "../../core/cli/text.ts";
import {
  CheckoutAmbiguous,
  otherWorkspacesOf,
  withProjectNames,
  workspacesOf,
} from "../../core/configuration/findWorkspace.ts";
import {
  type Layout,
  loadLayout,
  validateConfig,
  type WorkspaceConfig,
} from "../../core/configuration/layout.ts";
import { repositoryTop, systemGit } from "../../core/git.ts";
import { type Json, ValidationError } from "../../core/validate.ts";
import { writtenRegistry } from "../../registry/store.ts";
import type { StoreServiceContext } from "../../store/context.ts";
import { callerIn, rootCaller } from "../../store/sessions/identity.ts";
import { Usage, type Values } from "../args.ts";
import { withUnchangedConfig, writeConfig } from "../configEdit.ts";
import { interruptedMove, type MoveOutput, moveProjects, projectsAt } from "../move.ts";
import { refuseTakenProjects } from "../namedWorkspace.ts";
import type { SessionLookup } from "../sessionLookup.ts";
import { moveCommit, moveText } from "../sessionText.ts";
import { storeVerb } from "../store/context.ts";
import { workspaceLayout } from "../store/messages.ts";
import { INIT_OPTIONS } from "./init.ts";
import { type File, fileLine, joinLines, nextSteps, writtenPaths } from "./initText.ts";
import { lastingEntry } from "./pin.ts";
import { type AddedProject, optionProblem, planProjects } from "./projects.ts";
import {
  assertIgnored,
  ensureWorkFolder,
  projectCheckout,
  roleInstructionsPlan,
  workFolder,
  writeRoleInstructions,
} from "./scaffold.ts";
import { planCheckouts } from "./workspace.ts";

export const PROJECT_ADD_OPTIONS = {
  ...INIT_OPTIONS,
  from: { type: "string" },
  move: { type: "boolean" },
} as const;

interface ProjectAddOutput {
  readonly schema: 1;
  readonly projects: readonly AddedProject[];
  readonly config: string;
  /** The changed files that Git tracks. */
  readonly commit: readonly string[];
  /** Whether the workspace had every project already, so that nothing changed. */
  readonly duplicate: boolean;
  /** What it did with each file outside the configuration that it wrote or that Git tracks. */
  readonly files: readonly File[];
  /** What came over from another workspace, else null. */
  readonly moved: MoveOutput | null;
  readonly next: readonly string[];
  /** The command with which an agent joins that the kit did not start. */
  readonly join: string;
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
 * Plan the files of the projects `added` to the workspace, which refuses, and return their writer.
 */
function planFiles(
  context: StoreServiceContext,
  config: WorkspaceConfig,
  added: readonly AddedProject[],
): () => { readonly commit: readonly string[]; readonly files: readonly File[] } {
  const work = added.map(({ path }) => workFolder(path)).filter(({ keepMissing }) => keepMissing);
  const roles = added.flatMap(({ project }) => config.projects[project]!.roles);
  const instructions = roleInstructionsPlan(realpathSync(context.layout.root), config, roles);
  const writeCheckouts = planCheckouts(context, config);
  return () => {
    work.forEach(ensureWorkFolder);
    writeRoleInstructions(instructions);
    const tracked = [
      ...work.map(({ keep }) => ({ action: "create", path: keep })),
      ...instructions
        .filter(({ action }) => action === "create")
        .map(({ action, path }) => ({ action, path })),
    ];
    return { commit: writtenPaths(tracked), files: [...tracked, ...writeCheckouts()] };
  };
}

const TAKEN = "add the project alone with --project ID and an unused ID";

/** Apply `project add PATH...`. */
function addProjects(
  context: StoreServiceContext & { readonly cwd: string },
  values: Values,
  paths: readonly string[],
): ProjectAddOutput {
  const { cwd, env, layout } = context;
  const git = systemGit(env);
  const root = realpathSync(layout.root);
  // The operator or any registered session; it refuses another.
  callerIn(writtenRegistry(layout), env);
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
  const entry = lastingEntry(root, context.entry);
  const only = results.length === 1 ? results[0]!.project : "PROJECT";
  const report = {
    config: resolve(layout.configFile),
    join: command(entry, root, `session join ${only}`),
    projects: results,
    schema: 1 as const,
  };
  if (added.length === 0) {
    return { ...report, commit: [], duplicate: true, files: [], moved: null, next: [] };
  }
  const next = { ...raw, projects };
  const config = validated(next, added[0]!.project, values);
  const write = planFiles(context, config, added);
  const ids = added.map(({ project }) => project);
  const { commit, files } = withUnchangedConfig(layout, before, () =>
    withProjectNames(() => {
      refuseTakenProjects(ids, [root], TAKEN);
      const written = write();
      writeConfig(layout, next);
      return written;
    }),
  );
  const names = ids.join(" ");
  // The second project changes the names of the tmux sessions, and a plain start moves the windows.
  const isSecond =
    Object.keys(layout.config.projects).length === 1 &&
    (writtenRegistry(layout)?.sessions.length ?? 0) > 0;
  return {
    ...report,
    commit: [report.config, ...commit],
    duplicate: false,
    files,
    moved: null,
    next: [
      command(entry, root, "check"),
      ...(isSecond ? [command(entry, root, "session start")] : []),
      command(entry, root, `session start ${names} --harness HARNESS`),
    ],
  };
}

/** The one workspace other than `root` that has some of `checkouts`, or null. */
function otherWorkspace(root: string, checkouts: readonly string[]): string | null {
  const owners = new Set<string>();
  for (const checkout of checkouts) {
    const roots = otherWorkspacesOf(checkout, root);
    if (roots.length > 1) {
      throw new CheckoutAmbiguous(checkout, roots);
    }
    roots.forEach((owner) => owners.add(owner));
  }
  if (owners.size > 1) {
    throw new Usage("the PATHs are in different workspaces: move those of one at a time");
  }
  return [...owners][0] ?? null;
}

/**
 * Apply `project add PATH... --move`, which also adds the checkouts that no workspace has, or
 * `project add --from PATH`, which brings over every project of that workspace.
 */
async function bringProjects(
  context: StoreServiceContext & { readonly cwd: string },
  { from, move, ...options }: Values,
  paths: readonly string[],
): Promise<ProjectAddOutput> {
  const { cwd, env, layout } = context;
  if (from !== undefined && (move !== undefined || paths.length > 0)) {
    throw new Usage("--from moves every project of a workspace: omit PATH and --move");
  }
  if (from === undefined && paths.length === 0) {
    throw new Usage("--move needs PATH");
  }
  if (Object.keys(options).length > 0) {
    throw new Usage(
      "a project moves with its ID, names and roles: omit --project, --role, --name and --short",
    );
  }
  // Also when no PATH is in another workspace, so that nothing moves.
  rootCaller(layout, callerIn(writtenRegistry(layout), env));
  const git = systemGit(env);
  const root = realpathSync(layout.root);
  assertIgnored(git, root, false);
  const entry = lastingEntry(root, context.entry);
  const target = { ...context, ...(entry === undefined ? {} : { entry }) };
  const moving = (source: Layout, projects: readonly string[]) =>
    moveProjects(target, source, projects);
  const report = (moved: MoveOutput): ProjectAddOutput => ({
    commit: moveCommit(moved),
    config: resolve(layout.configFile),
    duplicate: false,
    files: [],
    join: command(entry, root, "session join PROJECT"),
    moved,
    next: moved.next,
    projects: moved.projects.map((project) => ({ ...project, duplicate: false })),
    schema: 1,
  });
  if (from !== undefined) {
    return report(await moving(workspaceLayout(env, resolve(cwd, from as string)), []));
  }
  const checkouts = [...new Set(paths.map((path) => projectCheckout(git, resolve(cwd, path))))];
  const interrupted = await interruptedMove(target, checkouts);
  const other = interrupted === undefined ? otherWorkspace(root, checkouts) : null;
  let moved: MoveOutput | null = null;
  if (interrupted !== undefined) {
    moved = await moving(interrupted.source, interrupted.projects);
  } else if (other !== null) {
    const source = loadLayout(other);
    // The checkouts that come from no workspace are added after the move, so refuse them before it.
    const raw = JSON.parse(readFileSync(layout.configFile, "utf8")) as Json;
    const fresh = checkouts.filter((path) => !workspacesOf(path).includes(other));
    const { results } = planProjects(root, { config: layout.config, raw }, fresh, {});
    const ids = results.filter(({ duplicate }) => !duplicate).map(({ project }) => project);
    refuseTakenProjects(ids, [root], TAKEN);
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
    commit: [...new Set([...brought.commit, ...added.commit])],
    duplicate: false,
    moved,
    next: [...moved.next, ...added.next],
    projects: [...brought.projects, ...added.projects],
  };
}

function projectAddText(result: ProjectAddOutput, find: SessionLookup): string {
  const { moved, projects } = result;
  if (moved === null) {
    return addedText(result);
  }
  const rest = projects.filter(
    ({ project }) => !moved.projects.some((other) => other.project === project),
  );
  return (
    moveText(moved, find) +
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
  commit,
  duplicate: unchanged,
  files,
  join,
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
    ...(unchanged ? [] : [...nextSteps(commit, next), ...joinLines(join)]),
  ]);

export const projectAdd: Handler = storeVerb(
  "project add",
  PROJECT_ADD_OPTIONS,
  (context, values, paths) => {
    if (values.move !== undefined || values.from !== undefined) {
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
