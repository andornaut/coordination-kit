// `check [APP]`: read-only validation of every configured app, or of one. For each app it checks
// work-file front matter and design index tables in the working tree, and local links in its
// documentation (`docs/` and top-level Markdown) at HEAD; links in finished work files are records
// and are not checked. It lists marked rules to verify against code and the documentation that
// could be shortened (finished items and superseded sections). An app other than the root with its
// own coordination-kit.json is a finding: an app belongs to exactly one root. So is a role the app
// declares in `roles` without a brief root, without its brief file, or whose brief file is also an
// app's brief. So is a default branch that its remote's HEAD ref does not name although the remote
// exists, or that cannot be read at all. Each deprecated key of the configuration is a note, which
// does not fail the check.
// Prints one JSON object; exits 0 when no app has a finding, else 1 after printing it.
import { existsSync, realpathSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { join, relative, resolve, sep } from "node:path";

import { EXIT_INVALID, EXIT_OK, type Handler } from "../core/cli/io.ts";
import { appBriefPath, declaredRole, roleBriefPath } from "../core/configuration/briefs.ts";
import { CONFIG_FILE_NAME, type Layout, loadLayout } from "../core/configuration/layout.ts";
import { type GitRunner, systemGit } from "../core/git.ts";
import { journalRenames } from "../store/context.ts";
import { type App, appNamed, hasRemote, listApps } from "../work/apps.ts";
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

/** A deprecated configuration key: accepted, ignored and removed in the next major release. */
interface Note {
  readonly path: string;
  readonly pointer: string;
  readonly code: "config-deprecated";
  readonly message: string;
}

interface AppCheck {
  readonly app: string;
  readonly path: string;
  readonly ok: boolean;
  /** The HEAD commit documentation was read at, and whether tracked files differ from it. */
  readonly revision: string | null;
  readonly dirty: boolean | null;
  readonly workItems: number;
  readonly designAreas: number;
  readonly findings: readonly Finding[];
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
 * Each role the app declares in `roles` without its own brief: no brief root applies to the app,
 * the file is missing from it, or it is also the brief of an app. An app without declared roles
 * needs no brief.
 */
function briefFindings(layout: Layout, app: App): Finding[] {
  const root = realpathSync(layout.root);
  const location = (path: string) => relative(app.path, path).split(sep).join("/");
  const appBriefs = new Map(
    Object.keys(layout.config.apps).map((id) => [appBriefPath(root, layout.config, id), id]),
  );
  return app.roles.filter(declaredRole).flatMap((role): Finding[] => {
    const brief = roleBriefPath(root, layout.config, role);
    if (brief === null) {
      return [
        {
          code: "brief-root-missing",
          message: `role ${role} has no brief: set briefRoot on app ${app.id} or at the top level`,
          path: location(realpathSync(layout.configFile)),
        },
      ];
    }
    const other = appBriefs.get(brief);
    if (other !== undefined) {
      return [
        {
          code: "brief-name-conflict",
          message: `role ${role} and app ${other} share the brief ${brief}: give one its own briefRoot`,
          path: location(brief),
        },
      ];
    }
    if (statSync(brief, { throwIfNoEntry: false })?.isFile() === true) {
      return [];
    }
    return [
      {
        code: "brief-missing",
        message: `role ${role} has no brief: create ${brief}`,
        path: location(brief),
      },
    ];
  });
}

/** A default branch that neither the configuration, the remote's HEAD ref nor the checkout gives. */
function branchFindings(git: GitRunner, app: App): Finding[] {
  if (app.checkout === null || app.branchSource !== "fallback") {
    return [];
  }
  return [
    {
      code: "branch-unresolved",
      message: hasRemote(git, app.checkout, app.remote)
        ? `remote ${app.remote} has no HEAD ref, so the default branch reads as main: ` +
          `run git remote set-head ${app.remote} --auto`
        : "the primary checkout has no current branch, so the default branch reads as main: " +
          "check out the default branch",
      path: ".",
    },
  ];
}

function checkApp(git: GitRunner, layout: Layout, app: App): AppCheck {
  const layoutFindings = [
    ...rootConflicts(layout, app),
    ...briefFindings(layout, app),
    ...branchFindings(git, app),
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
    return { ...empty, app: app.id, findings, ok: false, path: app.path };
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
    app: app.id,
    candidates: (plan?.proposals ?? []).filter(({ path }) => documentation(path)),
    designAreas: work.designAreas,
    dirty: audit?.dirty ?? null,
    findings,
    ok: findings.length === 0,
    path: app.path,
    revision: audit?.head ?? null,
    rules: (audit?.rules ?? []).filter(({ path }) => documentation(path)),
    workItems: work.workItems,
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
  const checked = apps.map((app) => checkApp(git, layout, app));
  const ok = checked.every((app) => app.ok);
  const notes: Note[] = (layout.config.deprecated ?? []).map(({ message, pointer }) => ({
    code: "config-deprecated",
    message: `${pointer.slice(1)} ${message}`,
    path: CONFIG_FILE_NAME,
    pointer,
  }));
  io.out(`${JSON.stringify({ apps: checked, notes, ok, schema: 1 })}\n`);
  return ok ? EXIT_OK : EXIT_INVALID;
};
