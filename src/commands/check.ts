// `check [APP]`: read-only validation of every configured app, or of one. For each app it checks
// work-file front matter and the topic summaries in the working tree. From a linked worktree of an
// app's checkout, it reads that worktree. An app other than the root with its own
// coordination-kit.json is a finding: an app belongs to exactly one root. So is a crew the app
// declares in `crews` without its instructions file, or whose file is also an app's instructions.
// So is a checkout without exactly one Git remote, and one whose remote has no HEAD ref.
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
import { CONFIG_FILE_NAME, type Layout } from "../core/configuration/layout.ts";
import { type GitRunner, systemGit } from "../core/git.ts";
import { journalRenames } from "../store/context.ts";
import { type App, appNamed, listApps } from "../work/apps.ts";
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

/**
 * A checkout without exactly one Git remote, named without its URL, and a default branch that the
 * remote's HEAD ref does not give.
 */
function remoteFindings(app: App): Finding[] {
  if (app.checkout === null) {
    return [];
  }
  if (app.remotes.length === 0) {
    return [
      {
        code: "remote-missing",
        message:
          "the checkout has no Git remote: add the one remote that publishes the default branch",
        path: ".",
      },
    ];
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

/** The Git worktree holding `cwd`: its top directory and common Git directory, or null. */
function callerWorktree(git: GitRunner, cwd: string): { top: string; common: string } | null {
  try {
    const [top, common] = git(cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-common-dir",
    ])
      .trimEnd()
      .split("\n");
    return top && common ? { common: realpathSync(common), top: realpathSync(top) } : null;
  } catch {
    return null;
  }
}

/**
 * The checkout `check` reads for `app`: the caller's linked worktree when it is one of the app's
 * checkout, else the app's primary checkout.
 */
function readCheckout(
  git: GitRunner,
  caller: { top: string; common: string } | null,
  checkout: string,
): string {
  if (caller === null || caller.top === realpathSync(checkout)) {
    return checkout;
  }
  try {
    const common = git(checkout, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    return realpathSync(common.trimEnd()) === caller.common ? caller.top : checkout;
  } catch {
    return checkout;
  }
}

function checkApp(
  git: GitRunner,
  layout: Layout,
  app: App,
  caller: { top: string; common: string } | null,
): {
  readonly report: AppCheck;
  readonly findings: readonly Finding[];
  readonly warnings: readonly SummaryWarning[];
} {
  const layoutFindings = [
    ...rootConflicts(layout, app),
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
      warnings: [],
    };
  }
  // From a linked worktree of the app's checkout, its work files are the worktree's; the
  // configuration, crews and remote stay the primary checkout's.
  const checkout = readCheckout(git, caller, app.checkout);
  const path = app.within === "" ? checkout : join(checkout, ...app.within.split("/"));
  const work = checkWork(hostname(), path, app);
  const limits = layout.config.apps[app.id]!.summaries;
  return {
    findings: [...layoutFindings, ...work.findings, ...checkSummaries(hostname(), limits, path)],
    report: { app: app.id, checkout, path: app.path, workItems: work.workItems },
    warnings: summaryWarnings(limits, summarySizes(path)),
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
  return textOf([
    ...problems.map(({ code, line, message, path, subject }) =>
      // A problem of the app's directory itself names the app alone.
      problemLine(
        "error",
        path === "." ? subject! : fileSubject(subject!, path!, line),
        message,
        code,
      ),
    ),
    ...warnings.map(({ code, message, path, subject }) =>
      problemLine("warning", fileSubject(subject!, path!), message, code),
    ),
    problemCount(
      problems.length,
      warnings.length,
      `${counted(items, "work file").toLowerCase()} of ${apps.map(({ app }) => app).join(", ")}`,
    ),
  ]);
}

export const check: Handler = storeVerb(
  "check",
  {},
  ({ cwd, env, layout }, _values, names) => {
    const git = systemGit(env);
    const all = listApps(git, layout, journalRenames(layout));
    const apps = names.length === 0 ? all : [...new Set(names)].map((name) => appNamed(all, name));
    const caller = callerWorktree(git, cwd);
    const checked = apps.map((app) => ({ app: app.id, ...checkApp(git, layout, app, caller) }));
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
    const ok = problems.length === 0;
    return { apps: checked.map(({ report }) => report), ok, problems, warnings };
  },
  checkText,
  ["[APP...]"],
  ({ ok }) => (ok ? undefined : "problems"),
);
