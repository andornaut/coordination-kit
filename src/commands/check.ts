// `check [APP]`: read-only validation of every configured app, or of one. For each app it checks
// work-file front matter and design index tables in the working tree, and local links in its
// documentation (`docs/` and top-level Markdown) at HEAD; links in finished work files are records
// and are not checked. It lists marked rules to verify against code and the documentation that
// could be shortened (finished items and superseded sections). An app other than the root with its
// own coordination-kit.json is a finding: an app belongs to exactly one root. So is a role the app
// declares in `roles` without its instructions file, or whose file is also an app's instructions.
// So is a checkout without exactly one Git remote, and one whose remote has no HEAD ref. Each
// deprecated key of the configuration is a warning, which does not fail the check.
// Prints one JSON object; exits 0 when there is no problem, else 1 after printing it.
import { existsSync, realpathSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { join, relative, resolve, sep } from "node:path";

import { EXIT_INVALID, EXIT_OK, type Handler, jsonLine, type Problem } from "../core/cli/io.ts";
import {
  appInstructionsPath,
  declaredRole,
  roleInstructionsPath,
} from "../core/configuration/instructions.ts";
import { CONFIG_FILE_NAME, type Layout, loadLayout } from "../core/configuration/layout.ts";
import { type GitRunner, systemGit } from "../core/git.ts";
import { journalRenames } from "../store/context.ts";
import { type App, appNamed, listApps } from "../work/apps.ts";
import { checkWork } from "../workfiles/check.ts";
import { auditDocs, type DocsAudit } from "../workfiles/docsAudit.ts";
import { type DocsCompactionPlan, planDocsCompaction } from "../workfiles/docsCompact.ts";
import { field, OPEN_STATUSES, readWorkFiles } from "../workfiles/files.ts";
import { errorMessage, fail, optionalPositional, usage } from "./args.ts";

export const CHECK_OPTIONS = {} as const;

interface Finding {
  readonly path: string;
  readonly line?: number;
  readonly code: string;
  readonly message: string;
}

interface AppCheck {
  readonly app: string;
  readonly path: string;
  /** The HEAD commit documentation was read at, and whether tracked files differ from it. */
  readonly revision: string | null;
  readonly dirty: boolean | null;
  readonly workItems: number;
  readonly designAreas: number;
  readonly rules: DocsAudit["rules"];
  readonly candidates: DocsCompactionPlan["proposals"];
}

/** The app's documentation: `docs/` and its top-level Markdown files. */
function documentation(path: string): boolean {
  return path.startsWith("docs/") || !path.includes("/");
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
 * Each role the app declares in `roles` without its own instructions: the file is missing from the
 * app's instructions root, or it is also the instructions of an app. An app without declared roles
 * needs no role instructions.
 */
function instructionsFindings(layout: Layout, app: App): Finding[] {
  const root = realpathSync(layout.root);
  const location = (path: string) => relative(app.path, path).split(sep).join("/");
  const appFiles = new Map(
    Object.keys(layout.config.apps).map((id) => [appInstructionsPath(root, layout.config, id), id]),
  );
  return app.roles.filter(declaredRole).flatMap((role): Finding[] => {
    const file = roleInstructionsPath(root, layout.config, role)!;
    const other = appFiles.get(file);
    if (other !== undefined) {
      return [
        {
          code: "instructions-name-conflict",
          message:
            `role ${role} and app ${other} share the instructions ${file}: ` +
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
        message: `role ${role} has no instructions: create ${file}`,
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

function checkApp(
  git: GitRunner,
  layout: Layout,
  app: App,
): { readonly report: AppCheck; readonly findings: readonly Finding[] } {
  const layoutFindings = [
    ...rootConflicts(layout, app),
    ...instructionsFindings(layout, app),
    ...remoteFindings(app),
  ];
  const empty = {
    candidates: [],
    designAreas: 0,
    dirty: null,
    revision: null,
    rules: [],
    workItems: 0,
  };
  if (app.reason !== null || app.checkout === null) {
    const findings = [
      { code: "app-unavailable", message: app.reason ?? "no checkout", path: "." },
      ...layoutFindings,
    ];
    return { findings, report: { ...empty, app: app.id, path: app.path } };
  }
  const work = checkWork(hostname(), app.path, app);
  const findings: Finding[] = [...layoutFindings, ...work.findings];
  let audit: DocsAudit | null = null;
  let plan: DocsCompactionPlan | null = null;
  try {
    audit = auditDocs(git, app.checkout, undefined, app.within);
    plan = planDocsCompaction(git, app.checkout, undefined, app.within, app.branch);
  } catch (error) {
    findings.push({ code: "docs-unavailable", message: errorMessage(error), path: "docs" });
  }
  const finished = new Set(
    readWorkFiles(app.path)
      .filter((file) => !(OPEN_STATUSES as readonly string[]).includes(field(file, "status") ?? ""))
      .map((file) => file.path.split("\\").join("/")),
  );
  findings.push(
    ...(audit?.findings ?? []).filter(({ path }) => documentation(path) && !finished.has(path)),
  );
  return {
    findings,
    report: {
      app: app.id,
      candidates: (plan?.proposals ?? []).filter(({ path }) => documentation(path)),
      designAreas: work.designAreas,
      dirty: audit?.dirty ?? null,
      path: app.path,
      revision: audit?.head ?? null,
      rules: (audit?.rules ?? []).filter(({ path }) => documentation(path)),
      workItems: work.workItems,
    },
  };
}

export const check: Handler = (io, root, args) => {
  const printUsage = (error: unknown) => usage(io, "check", CHECK_OPTIONS, error);
  let name: string | null;
  try {
    name = optionalPositional(CHECK_OPTIONS, args).positional;
  } catch (error) {
    return printUsage(error);
  }
  const git = systemGit(io.env);
  let apps: App[];
  let layout: Layout;
  try {
    layout = loadLayout(root);
    const all = listApps(git, layout, journalRenames(io.env, layout));
    apps = name === null ? all : [appNamed(all, name)];
  } catch (error) {
    return fail(io, error, printUsage);
  }
  const checked = apps.map((app) => ({ app: app.id, ...checkApp(git, layout, app) }));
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
  // A deprecated configuration key: accepted and removed in the next major release.
  const warnings: Problem[] = (layout.config.deprecated ?? []).map(({ message, pointer }) => ({
    code: "config-deprecated",
    message: `${pointer.slice(1)} ${message}`,
    path: CONFIG_FILE_NAME,
  }));
  const ok = problems.length === 0;
  io.out(jsonLine({ apps: checked.map(({ report }) => report), ok, problems, warnings }));
  return ok ? EXIT_OK : EXIT_INVALID;
};
