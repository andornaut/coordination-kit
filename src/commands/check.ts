// `check [APP]`: read-only validation of every configured app, or of one. For each app it checks
// work-file front matter and the topic summaries in the working tree. From a linked worktree of an
// app's checkout, it reads that worktree. An app other than the root with its own
// coordination-kit.json is a finding: an app belongs to exactly one root. So is a crew the app
// declares in `crews` without its instructions file, or whose file is also an app's instructions.
// So is a checkout outside the root's whose link does not name this workspace.
// So is a checkout with several Git remotes, and one whose remote has no HEAD ref. A checkout
// without a remote is a warning. Without APP, it also checks what the sessions need to launch
// and, with `launch.delivery` set, Delivery Kit.
// Exits 0 when there is no problem, else 1 after its report.
import { existsSync, realpathSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { join, relative, resolve, sep } from "node:path";

import type { Handler, Problem } from "../core/cli/io.ts";
import { counted, fileSubject, problemCount, problemLine, textOf } from "../core/cli/text.ts";
import {
  appInstructionsPath,
  crewInstructionsPath,
  declaredCrew,
} from "../core/configuration/instructions.ts";
import { CONFIG_FILE_NAME, crewKeys, type Layout } from "../core/configuration/layout.ts";
import {
  linkedWorkspace,
  linkFile,
  repositoryTop,
  workspaceOf,
  WorkspaceUnknown,
} from "../core/configuration/workspaceLink.ts";
import { systemGit, type Worktree } from "../core/git.ts";
import { checkSessions } from "../launch/index.ts";
import { claudeLaunchDirectory, crewWorkingDirectory } from "../registry/crewDirectory.ts";
import { readRegistry } from "../registry/store.ts";
import { journalRenames } from "../store/context.ts";
import { type App, appNamed, listApps } from "../work/apps.ts";
import { callerWorktree, worktreeFor } from "../work/worktree.ts";
import { checkSummaries, checkWork } from "../workfiles/check.ts";
import { summarySizes, type SummaryWarning, summaryWarnings } from "../workfiles/summaries.ts";
import { storeVerb } from "./store/context.ts";

interface Finding {
  readonly path: string;
  readonly line?: number;
  readonly code: string;
  readonly message: string;
}

interface AppCheck {
  readonly app: string;
  readonly path: string;
  /** The checkout whose files were read: the caller's linked worktree, else the primary one. */
  readonly checkout: string | null;
  readonly workItems: number;
}

/**
 * An app other than the root that is a root of its own: a coordination-kit.json in its directory or
 * at the top of its checkout, other than the root's own.
 */
function rootConflicts(layout: Layout, app: App): Finding[] {
  const root = realpathSync(layout.root);
  if (app.path === root) {
    return [];
  }
  const own = realpathSync(layout.configFile);
  const top =
    app.within === "" ? app.path : resolve(app.path, ...app.within.split("/").map(() => ".."));
  return [...new Set([app.path, top])]
    .map((directory) => join(directory, CONFIG_FILE_NAME))
    .filter((file) => existsSync(file) && realpathSync(file) !== own)
    .map((file) => ({
      code: "app-root-conflict",
      message: `app ${app.id} has its own ${CONFIG_FILE_NAME}; an app belongs to exactly one root`,
      path: relative(app.path, file).split(sep).join("/"),
    }));
}

/** A checkout other than the root's whose link does not name this workspace. */
function linkFindings(layout: Layout, app: App): Finding[] {
  if (app.checkout === null) {
    return [];
  }
  const root = realpathSync(layout.root);
  const checkout = realpathSync(app.checkout);
  // One with its own configuration is a finding already.
  if (checkout === repositoryTop(root) || existsSync(join(checkout, CONFIG_FILE_NAME))) {
    return [];
  }
  const path = relative(app.path, linkFile(checkout)).split(sep).join("/");
  try {
    const linked = linkedWorkspace(checkout);
    if (linked === root) {
      return [];
    }
    const owner = workspaceOf(checkout);
    if (owner !== null) {
      const message = `the checkout is in the workspace ${owner} too: run app remove in one of them`;
      return [{ code: "app-root-conflict", message, path }];
    }
    const problem =
      linked === null
        ? "the checkout has no link to this workspace"
        : `the link of the checkout names ${linked}, which does not have it`;
    return [{ code: "link-invalid", message: `${problem}: run init`, path }];
  } catch (error) {
    if (error instanceof WorkspaceUnknown) {
      return [{ code: "workspace-unknown", message: error.message, path }];
    }
    throw error;
  }
}

/**
 * Each crew the app declares in `crews` without its own instructions: the file is missing from the
 * app's instructions root, or it is also the instructions of an app. An app without declared crews
 * needs no crew instructions.
 */
function instructionsFindings(layout: Layout, app: App): Finding[] {
  const root = realpathSync(layout.root);
  const location = (path: string) => relative(app.path, path).split(sep).join("/");
  const appFiles = new Map(
    Object.keys(layout.config.apps).map((id) => [appInstructionsPath(root, layout.config, id), id]),
  );
  return app.crews.filter(declaredCrew).flatMap((crew): Finding[] => {
    const file = crewInstructionsPath(root, layout.config, crew)!;
    const other = appFiles.get(file);
    if (other !== undefined) {
      return [
        {
          code: "instructions-name-conflict",
          message:
            `crew ${crew} and app ${other} share the instructions ${file}: ` +
            "give one its own instructionsRoot",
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
        message: `crew ${crew} has no instructions: create ${file}`,
        path: location(file),
      },
    ];
  });
}

/** A checkout without a Git remote, as a project that is published nowhere has. */
function localOnlyWarnings(app: App): Finding[] {
  return app.checkout === null || app.remotes.length > 0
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
function remoteFindings(app: App): Finding[] {
  if (app.checkout === null || app.remotes.length === 0) {
    return [];
  }
  if (app.remote === null) {
    return [
      {
        code: "remote-ambiguous",
        message:
          `the checkout has several Git remotes (${app.remotes.join(", ")}): ` +
          "keep only the one that publishes the default branch",
        path: ".",
      },
    ];
  }
  if (app.branchSource !== "fallback") {
    return [];
  }
  return [
    {
      code: "branch-unresolved",
      message:
        `remote ${app.remote} has no HEAD ref, so the default branch reads as main: ` +
        `run git remote set-head ${app.remote} --auto`,
      path: ".",
    },
  ];
}

function checkApp(
  layout: Layout,
  app: App,
  caller: Worktree | null,
): {
  readonly report: AppCheck;
  readonly findings: readonly Finding[];
  readonly warnings: readonly (Finding | SummaryWarning)[];
} {
  const layoutFindings = [
    ...rootConflicts(layout, app),
    ...linkFindings(layout, app),
    ...instructionsFindings(layout, app),
    ...remoteFindings(app),
  ];
  if (app.reason !== null || app.checkout === null) {
    const findings = [
      { code: "app-unavailable", message: app.reason ?? "no checkout", path: "." },
      ...layoutFindings,
    ];
    return {
      findings,
      report: { app: app.id, checkout: null, path: app.path, workItems: 0 },
      warnings: localOnlyWarnings(app),
    };
  }
  // From a linked worktree of the app's checkout, its work files are the worktree's; the
  // configuration, crews and remote stay the primary checkout's.
  const checkout = worktreeFor(caller, app.checkout);
  const path = app.within === "" ? checkout : join(checkout, ...app.within.split("/"));
  const work = checkWork(hostname(), path, app);
  const limits = layout.config.apps[app.id]!.summaries;
  return {
    findings: [...layoutFindings, ...work.findings, ...checkSummaries(hostname(), limits, path)],
    report: { app: app.id, checkout, path: app.path, workItems: work.workItems },
    warnings: [...localOnlyWarnings(app), ...summaryWarnings(limits, summarySizes(path))],
  };
}

/** One line per problem and warning, then the count of them and of what was checked. */
function checkText(result: {
  readonly apps: readonly AppCheck[];
  readonly problems: readonly Problem[];
  readonly warnings: readonly Problem[];
}): string {
  const { apps, problems, warnings } = result;
  const items = apps.reduce((sum, { workItems }) => sum + workItems, 0);
  // A problem of the app's directory itself names the app alone.
  const lineOf = (severity: "error" | "warning", { code, line, message, path, subject }: Problem) =>
    problemLine(
      severity,
      path === undefined || path === "." ? subject! : fileSubject(subject!, path, line),
      message,
      code,
    );
  return textOf([
    ...problems.map((problem) => lineOf("error", problem)),
    ...warnings.map((warning) => lineOf("warning", warning)),
    problemCount(
      problems.length,
      warnings.length,
      `${counted(items, "work file").toLowerCase()} of ${apps.map(({ app }) => app).join(", ")}`,
    ),
  ]);
}

/** The problems and warnings of the root's `launch` settings, from files only. */
function sessionFindings(layout: Layout, env: NodeJS.ProcessEnv) {
  const { config } = layout;
  const root = realpathSync(layout.root);
  const directories = (crew: string) => ({
    claudeLaunchCwd: claudeLaunchDirectory(root, config, crew),
    crew,
    cwd: crewWorkingDirectory(root, config, crew),
  });
  const { sessions } = readRegistry(layout);
  const crews = {
    apps: config.apps,
    crews: Object.fromEntries(crewKeys(config).map((crew) => [crew, directories(crew)])),
    root,
    sessions: Object.fromEntries(
      sessions.map(({ crew, harness, name }) => [name, { ...directories(crew), harness }]),
    ),
  };
  return checkSessions({ env }, crews, config.launch);
}

export const check: Handler = storeVerb(
  "check",
  {},
  ({ cwd, env, layout }, _values, names) => {
    const git = systemGit(env);
    const all = listApps(git, layout, journalRenames(layout));
    const apps = names.length === 0 ? all : [...new Set(names)].map((name) => appNamed(all, name));
    const caller = callerWorktree({ cwd, git });
    const checked = apps.map((app) => ({ app: app.id, ...checkApp(layout, app, caller) }));
    // Each problem names its app as `subject`, with `path` relative to the app's directory.
    const problems: Problem[] = checked.flatMap(({ app, findings }) =>
      findings.map(({ code, line, message, path }) => ({
        code,
        ...(line === undefined ? {} : { line }),
        message,
        path,
        subject: app,
      })),
    );
    const warnings: Problem[] = checked.flatMap(({ app, warnings: found }) =>
      found.map((warning) => ({ ...warning, subject: app })),
    );
    if (names.length === 0) {
      const sessions = sessionFindings(layout, env);
      problems.push(...sessions.problems);
      warnings.push(...sessions.warnings);
    }
    const ok = problems.length === 0;
    return { apps: checked.map(({ report }) => report), ok, problems, warnings };
  },
  checkText,
  ["[APP...]"],
  ({ ok }) => (ok ? undefined : "problems"),
);
