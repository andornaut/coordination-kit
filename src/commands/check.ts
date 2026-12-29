// `check [PROJECT]`: read-only validation of every configured project, or of one. For each project
// it checks work-file front matter and the topic summaries in the working tree. From a linked
// worktree of a project's checkout, it reads that worktree. A project other than the root with its
// own coordination-kit.json is a finding: a project belongs to exactly one root. So is a project ID
// that another workspace of the user has. So is a role the
// project declares in `roles` without its instructions file, or whose file is also a project's
// instructions. So is a checkout outside the root's whose link does not name this workspace. So is
// a checkout with several Git remotes, and one whose remote has no HEAD ref. A checkout without a
// remote is a warning. Without PROJECT, it also checks what the sessions need to launch and, with
// `launch.delivery` set, Delivery Kit. Exits 0 when there is no problem, else 1 after its report.
import { existsSync, realpathSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { join, relative, resolve, sep } from "node:path";

import type { Handler, Problem } from "../core/cli/io.ts";
import {
  counted,
  fileSubject,
  problemCount,
  problemLine,
  textOf,
  titled,
} from "../core/cli/text.ts";
import { VERSION } from "../core/cli/version.ts";
import { otherWorkspacesWith, unreadableRecords } from "../core/configuration/findWorkspace.ts";
import {
  namedRole,
  projectInstructionsPath,
  roleInstructionsPath,
} from "../core/configuration/instructions.ts";
import {
  CONFIG_FILE_NAME,
  coordinatorProject,
  type Layout,
  roleAddresses,
} from "../core/configuration/layout.ts";
import {
  linkedWorkspace,
  linkFile,
  repositoryTop,
  workspaceOf,
  WorkspaceUnknown,
} from "../core/configuration/workspaceLink.ts";
import { systemGit, type Worktree } from "../core/git.ts";
import { checkSessions } from "../launch/index.ts";
import { workingDirectory } from "../registry/roleDirectory.ts";
import { readRegistry } from "../registry/store.ts";
import { journalRenames } from "../store/context.ts";
import { listProjects, type Project, projectNamed } from "../work/projects.ts";
import { callerWorktree, worktreeFor } from "../work/worktree.ts";
import { checkSummaries, checkWork } from "../workfiles/check.ts";
import { summarySizes, type SummaryWarning, summaryWarnings } from "../workfiles/summaries.ts";
import type { Asked } from "./args.ts";
import { lostState } from "./lostState.ts";
import type { SessionLookup } from "./sessionLookup.ts";
import { lacksCopy, releaseArchive, unusedPin } from "./setup/pin.ts";
import { storeVerb } from "./store/context.ts";

interface Finding {
  readonly path: string;
  readonly line?: number;
  readonly code: string;
  readonly message: string;
}

interface ProjectCheck {
  readonly project: string;
  readonly path: string;
  /** The checkout whose files were read: the caller's linked worktree, else the primary one. */
  readonly checkout: string | null;
  readonly workItems: number;
}

/** A project whose ID another workspace has too, so that its addresses name two roles. */
const nameFindings = (layout: Layout, { id }: Project): Finding[] =>
  otherWorkspacesWith(id, layout.root).map((root) => ({
    code: "name-taken",
    message:
      `another workspace has a project of this name, ${root}: ` +
      `rename one with project rename ${id} NEW`,
    path: ".",
  }));

/**
 * A project other than the root that is a root of its own: a coordination-kit.json in its directory
 * or at the top of its checkout, other than the root's own.
 */
function rootConflicts(layout: Layout, project: Project): Finding[] {
  const root = realpathSync(layout.root);
  if (project.path === root) {
    return [];
  }
  const own = realpathSync(layout.configFile);
  const top =
    project.within === ""
      ? project.path
      : resolve(project.path, ...project.within.split("/").map(() => ".."));
  return [...new Set([project.path, top])]
    .map((directory) => join(directory, CONFIG_FILE_NAME))
    .filter((file) => existsSync(file) && realpathSync(file) !== own)
    .map((file) => ({
      code: "project-root-conflict",
      message: `the project has its own ${CONFIG_FILE_NAME}; keep only one root configuration`,
      path: relative(project.path, file).split(sep).join("/"),
    }));
}

/** A checkout other than the root's whose link does not name this workspace. */
function linkFindings(layout: Layout, project: Project): Finding[] {
  if (project.checkout === null) {
    return [];
  }
  const root = realpathSync(layout.root);
  const checkout = realpathSync(project.checkout);
  // One with its own configuration is a finding already.
  if (checkout === repositoryTop(root) || existsSync(join(checkout, CONFIG_FILE_NAME))) {
    return [];
  }
  const path = relative(project.path, linkFile(checkout)).split(sep).join("/");
  try {
    const linked = linkedWorkspace(checkout);
    if (linked === root) {
      return [];
    }
    const owner = workspaceOf(checkout);
    if (owner !== null) {
      const message =
        "the checkout belongs to another workspace too: run project remove PROJECT in one workspace";
      return [{ code: "project-root-conflict", message, path }];
    }
    const problem =
      linked === null
        ? "the checkout has no link to this workspace"
        : "the workspace link names a workspace that does not have this checkout";
    return [{ code: "link-invalid", message: `${problem}: run init`, path }];
  } catch (error) {
    if (error instanceof WorkspaceUnknown) {
      return [{ code: "workspace-unknown", message: error.message, path }];
    }
    throw error;
  }
}

/**
 * Each role the project declares in `roles` without its own instructions: the file is missing from
 * the project's instructions root, or it is also the instructions of a project. A project without
 * declared roles needs no role instructions.
 */
function instructionsFindings(layout: Layout, project: Project): Finding[] {
  const root = realpathSync(layout.root);
  const location = (path: string) => relative(project.path, path).split(sep).join("/");
  const projectFiles = new Map(
    Object.keys(layout.config.projects).map((id) => [
      projectInstructionsPath(root, layout.config, id),
      id,
    ]),
  );
  return project.roles.filter(namedRole).flatMap((address): Finding[] => {
    const file = roleInstructionsPath(root, layout.config, address)!;
    const other = projectFiles.get(file);
    if (other !== undefined) {
      return [
        {
          code: "instructions-name-conflict",
          message:
            "two configured names share these instructions: give each its own instructionsRoot",
          path: location(file),
        },
      ];
    }
    if (statSync(file, { throwIfNoEntry: false })?.isFile() === true) {
      return [];
    }
    return [
      {
        code: "instructions-missing",
        message: "the declared role has no instructions: create the file at this path",
        path: location(file),
      },
    ];
  });
}

/** A checkout without a Git remote, as a project that is published nowhere has. */
function localOnlyWarnings(project: Project): Finding[] {
  return project.checkout === null || project.remotes.length > 0
    ? []
    : [
        {
          code: "remote-missing",
          message:
            "the checkout has no Git remote: add one to publish the default branch, or leave it local",
          path: ".",
        },
      ];
}

/**
 * A checkout with several Git remotes, named without their URLs, and a default branch that the
 * remote's HEAD ref does not give.
 */
function remoteFindings(project: Project): Finding[] {
  if (project.checkout === null || project.remotes.length === 0) {
    return [];
  }
  if (project.remote === null) {
    return [
      {
        code: "remote-ambiguous",
        message:
          `the checkout has several Git remotes (${project.remotes.join(", ")}): ` +
          "keep only the one that publishes the default branch",
        path: ".",
      },
    ];
  }
  if (project.branchSource !== "fallback") {
    return [];
  }
  return [
    {
      code: "branch-unresolved",
      message:
        `remote ${project.remote} has no HEAD ref, so the default branch reads as main: ` +
        `run git remote set-head ${project.remote} --auto`,
      path: ".",
    },
  ];
}

function checkProject(
  layout: Layout,
  project: Project,
  caller: Worktree | null,
): {
  readonly report: ProjectCheck;
  readonly findings: readonly Finding[];
  readonly warnings: readonly (Finding | SummaryWarning)[];
} {
  const layoutFindings = [
    ...nameFindings(layout, project),
    ...rootConflicts(layout, project),
    ...linkFindings(layout, project),
    ...instructionsFindings(layout, project),
    ...remoteFindings(project),
  ];
  if (project.reason !== null || project.checkout === null) {
    const findings = [
      { code: "project-unavailable", message: project.reason ?? "no checkout", path: "." },
      ...layoutFindings,
    ];
    return {
      findings,
      report: { checkout: null, path: project.path, project: project.id, workItems: 0 },
      warnings: localOnlyWarnings(project),
    };
  }
  // From a linked worktree of the project's checkout, its work files are the worktree's; the
  // configuration, roles and remote stay the primary checkout's.
  const checkout = worktreeFor(caller, project.checkout);
  const path = project.within === "" ? checkout : join(checkout, ...project.within.split("/"));
  const work = checkWork(hostname(), path, project);
  const limits = layout.config.projects[project.id]!.summaries;
  return {
    findings: [...layoutFindings, ...work.findings, ...checkSummaries(hostname(), limits, path)],
    report: { checkout, path: project.path, project: project.id, workItems: work.workItems },
    warnings: [...localOnlyWarnings(project), ...summaryWarnings(limits, summarySizes(path))],
  };
}

/** What was checked, one line per problem and warning, then the count of them. */
function checkText(
  result: {
    readonly projects: readonly ProjectCheck[];
    readonly problems: readonly Problem[];
    readonly warnings: readonly Problem[];
  },
  _find: SessionLookup,
  { about }: Asked,
): string {
  const { problems, projects, warnings } = result;
  const items = projects.reduce((sum, { workItems }) => sum + workItems, 0);
  // A problem of the project's directory itself names the project alone.
  const lineOf = (severity: "error" | "warning", { code, line, message, path, subject }: Problem) =>
    problemLine(
      severity,
      path === undefined || path === "." ? subject! : fileSubject(subject!, path, line),
      message,
      code,
    );
  return textOf([
    titled("Check", about, "of"),
    ...problems.map((problem) => lineOf("error", problem)),
    ...warnings.map((warning) => lineOf("warning", warning)),
    problemCount(problems.length, warnings.length, items === 0 ? "" : counted(items, "work file")),
  ]);
}

/** The problems and warnings of the root's `launch` settings, from files only. */
function sessionFindings(layout: Layout, env: NodeJS.ProcessEnv) {
  const { config } = layout;
  const root = realpathSync(layout.root);
  const directories = (address: string) => ({
    address,
    cwd: workingDirectory(root, config, address),
  });
  const { sessions } = readRegistry(layout);
  const roles = {
    projects: config.projects,
    roles: Object.fromEntries(
      roleAddresses(config).map((address) => [address, directories(address)]),
    ),
    root,
    sessions: Object.fromEntries(
      sessions.map(({ address, harness, name }) => [name, { ...directories(address), harness }]),
    ),
  };
  return checkSessions({ env }, roles, config);
}

/** The unusable records of the user's workspaces, whose project IDs are not compared. */
const recordWarnings = (): Problem[] =>
  unreadableRecords().map((path) => ({
    code: "workspace-record-unreadable",
    message:
      "it cannot be read, or names a workspace that belongs to another user, so the project IDs there " +
      "are not compared: delete it, and the next command in a workspace of yours records it again",
    subject: path,
  }));

/** A workspace that no project administers. */
const coordinatorWarnings = (layout: Layout): Problem[] =>
  coordinatorProject(layout) === null
    ? [
        {
          code: "coordinator-missing",
          message:
            "only the operator administers the workspace, and nobody gets the reports of failed wakes: " +
            "set coordinator to the ID of a project",
          subject: CONFIG_FILE_NAME,
        },
      ]
    : [];

/** A pin in package.json that nothing runs. */
const pinWarnings = ({ root }: Layout): Problem[] =>
  unusedPin(root)
    ? [
        {
          code: "kit-unused",
          message:
            "it names Coordination Kit, but the workspace uses the coordination-kit command: " +
            "run npm uninstall @andornaut/coordination-kit",
          subject: "package.json",
        },
      ]
    : [];

/** Delivery Kit without the copy of the kit that it calls. */
const copyProblems = ({ root }: Layout): Problem[] =>
  lacksCopy(root)
    ? [
        {
          code: "kit-missing",
          message:
            "Delivery Kit calls the copy in the root's node_modules, and there is none of 0.50.0 or newer: run " +
            `npm install --save-dev --ignore-scripts ${releaseArchive(VERSION)}`,
          subject: "coordination-kit",
        },
      ]
    : [];

export const check: Handler = storeVerb(
  "check",
  {},
  ({ cwd, env, layout }, _values, names) => {
    const git = systemGit(env);
    const all = listProjects(git, layout, journalRenames(layout));
    const projects =
      names.length === 0 ? all : [...new Set(names)].map((name) => projectNamed(all, name));
    const caller = callerWorktree({ cwd, git });
    const checked = projects.map((project) => ({
      project: project.id,
      ...checkProject(layout, project, caller),
    }));
    // Each problem names its project as `subject`, with `path` relative to the project's directory.
    const problems: Problem[] = checked.flatMap(({ findings, project }) =>
      findings.map(({ code, line, message, path }) => ({
        code,
        ...(line === undefined ? {} : { line }),
        message,
        path,
        subject: project,
      })),
    );
    const warnings: Problem[] = checked.flatMap(({ project, warnings: found }) =>
      found.map((warning) => ({ ...warning, subject: project })),
    );
    if (names.length === 0) {
      const sessions = sessionFindings(layout, env);
      problems.push(...lostState(layout), ...copyProblems(layout), ...sessions.problems);
      warnings.push(
        ...coordinatorWarnings(layout),
        ...pinWarnings(layout),
        ...sessions.warnings,
        ...recordWarnings(),
      );
    }
    const ok = problems.length === 0;
    return { ok, problems, projects: checked.map(({ report }) => report), schema: 2, warnings };
  },
  checkText,
  ["[PROJECT...]"],
  ({ ok }) => (ok ? undefined : "problems"),
);
