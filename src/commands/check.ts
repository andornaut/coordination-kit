// `check [APP]`: read-only validation of every configured app, or of one. For each app it checks
// work-file front matter and design index tables in the working tree, and local links in its
// documentation (`docs/` and top-level Markdown) at HEAD; links in finished work files are records
// and are not checked. It lists marked rules to verify against code and the documentation that
// could be shortened (finished items and superseded sections). Prints one JSON object; exits 0
// when no app has a finding, 1 otherwise, 2 on a usage error.
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, type Handler } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { systemGit } from "../core/git.ts";
import { type App, appNamed, listApps } from "../work/apps.ts";
import { checkWork } from "../workfiles/check.ts";
import { auditDocs, type DocsAudit } from "../workfiles/docsAudit.ts";
import { type DocsCompactionPlan, planDocsCompaction } from "../workfiles/docsCompact.ts";
import { field, OPEN_STATUSES, readWorkFiles } from "../workfiles/files.ts";
import { errorMessage, optionalPositional, refusalCode, usageHint } from "./args.ts";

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

function checkApp(git: ReturnType<typeof systemGit>, app: App): AppCheck {
  const empty = {
    candidates: [],
    designAreas: 0,
    dirty: null,
    revision: null,
    rules: [],
    workItems: 0,
  };
  if (app.reason !== null || app.checkout === null) {
    const findings = [{ code: "app-unavailable", message: app.reason ?? "no checkout", path: "." }];
    return { ...empty, app: app.id, findings, ok: false, path: app.path };
  }
  const work = checkWork(app.path, app);
  const findings: Finding[] = [...work.findings];
  let audit: DocsAudit | null = null;
  let plan: DocsCompactionPlan | null = null;
  try {
    audit = auditDocs(git, app.checkout, undefined, app.within);
    plan = planDocsCompaction(git, app.checkout, undefined, app.within);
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
  let name: string | null;
  try {
    name = optionalPositional(CHECK_OPTIONS, args).positional;
  } catch (error) {
    io.err(
      `coordination-kit: invalid_check_options (check)\n${usageHint("check", CHECK_OPTIONS, error)}`,
    );
    return EXIT_USAGE;
  }
  const git = systemGit(io.env);
  let apps: App[];
  try {
    const all = listApps(git, loadLayout(root));
    apps = name === null ? all : [appNamed(all, name)];
  } catch (error) {
    io.err(`coordination-kit: ${refusalCode(error, errorMessage(error))}\n`);
    return EXIT_INVALID;
  }
  const checked = apps.map((app) => checkApp(git, app));
  const ok = checked.every((app) => app.ok);
  io.out(`${JSON.stringify({ apps: checked, ok, schema: 1 })}\n`);
  for (const app of checked) {
    for (const finding of app.findings) {
      const at = finding.line === undefined ? finding.path : `${finding.path}:${finding.line}`;
      io.err(`coordination-kit: ${app.app}: ${at}: ${finding.code}: ${finding.message}\n`);
    }
  }
  return ok ? EXIT_OK : EXIT_INVALID;
};
