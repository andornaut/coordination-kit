// Inspect a built package without claiming that its source snapshot is an immutable commit.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isMain, run } from "./run.ts";
import { packagedDocs } from "./docs-check.ts";

const MANAGED_SKILLS = ["coordination-lifecycle", "coordination-session"];

export interface CheckContext {
  readonly CHECK_REVISION: string;
  readonly CHECK_SOURCE_SHA256: string;
  readonly CHECK_SOURCE_DIRTY: boolean;
}

export function checkContext(env: Readonly<Record<string, string | undefined>>): CheckContext {
  const { CHECK_REVISION, CHECK_SOURCE_SHA256, CHECK_SOURCE_DIRTY } = env;
  if (
    CHECK_REVISION === undefined ||
    !/^[0-9a-f]{40}$/.test(CHECK_REVISION) ||
    CHECK_SOURCE_SHA256 === undefined ||
    !/^[0-9a-f]{64}$/.test(CHECK_SOURCE_SHA256) ||
    (CHECK_SOURCE_DIRTY !== "true" && CHECK_SOURCE_DIRTY !== "false")
  ) {
    throw new Error("container snapshot provenance is missing or invalid");
  }
  return { CHECK_REVISION, CHECK_SOURCE_SHA256, CHECK_SOURCE_DIRTY: CHECK_SOURCE_DIRTY === "true" };
}

export function inspectionContext(env: Readonly<Record<string, string | undefined>>) {
  const supplied = ["CHECK_REVISION", "CHECK_SOURCE_SHA256", "CHECK_SOURCE_DIRTY"].some(
    (key) => env[key] !== undefined,
  );
  return {
    kind: "snapshot-package-inspection" as const,
    immutableCommitClaim: false as const,
    ...(supplied ? checkContext(env) : {}),
  };
}

export function inspectPackage(
  env: Readonly<Record<string, string | undefined>>,
  root: string,
): void {
  const context = inspectionContext(env);
  const scratch = mkdtempSync(join(tmpdir(), "coordination-kit-package-check-"));
  let result: ReturnType<typeof checkPackage>;
  try {
    result = checkPackage(env, root, context, scratch);
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
  console.log(JSON.stringify(result));
}

function checkPackage(
  env: Readonly<Record<string, string | undefined>>,
  root: string,
  context: ReturnType<typeof inspectionContext>,
  scratch: string,
) {
  const packed = spawnSync(
    "npm",
    ["pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", scratch],
    { cwd: root, encoding: "utf8" },
  );
  if (packed.status !== 0) throw new Error("package inspection failed: " + packed.stderr);
  const [metadata] = JSON.parse(packed.stdout) as [{ filename: string }];
  const archive = join(scratch, metadata.filename),
    extracted = join(scratch, "unpacked");
  mkdirSync(extracted);
  run(root, "tar", ["-xzf", archive, "-C", extracted]);
  const pkg = join(extracted, "package");
  const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) as {
    version: string;
    exports: Record<string, unknown>;
  };
  if (manifest.version !== readFileSync(join(root, "VERSION"), "utf8").trim())
    throw new Error("package version differs from VERSION");
  for (const doc of packagedDocs(root))
    if (!existsSync(join(pkg, doc))) throw new Error(`package ${doc} is missing`);
  if (existsSync(join(pkg, "docs", "work"))) throw new Error("package must not contain docs/work");
  const version = spawnSync(process.execPath, [join(pkg, "dist/cli.js"), "--version"], {
    encoding: "utf8",
  });
  if (version.status !== 0 || version.stdout.trim() !== manifest.version)
    throw new Error("package CLI version differs from package.json");
  // `role join` installs every managed skill from the packaged assets.
  for (const [harness, base, session] of [
    ["claude", ".claude", { CLAUDE_CODE_SESSION_ID: "00000000-0000-4000-8000-000000000001" }],
    ["codex", ".agents", { CODEX_THREAD_ID: "00000000-0000-4000-8000-000000000002" }],
  ] as const) {
    const project = join(scratch, `skills-${harness}`);
    mkdirSync(project);
    run(project, "git", ["init", "--quiet", "--initial-branch=main"]);
    const cli = (env: Readonly<Record<string, string>>, ...args: string[]) =>
      spawnSync(process.execPath, [join(pkg, "dist/cli.js"), ...args], {
        cwd: project,
        encoding: "utf8",
        env: { HOME: scratch, PATH: process.env.PATH, ...env },
      });
    writeFileSync(join(project, ".gitignore"), "/.*-kit/\n.worktrees/\n");
    const init = cli({}, "init", "--app", "pkg");
    if (init.status !== 0) throw new Error(`packaged init failed: ${init.stderr}`);
    const joined = cli(session, "role", "join", "pkg");
    const output =
      joined.status === 0 ? (JSON.parse(joined.stdout) as Record<string, unknown>) : {};
    const sync = output.skillSync as { status?: string; updated?: string[] } | undefined;
    if (joined.status !== 0 || sync?.status !== "synced") {
      throw new Error(`packaged join did not sync skills: ${harness} ${joined.stderr}`);
    }
    for (const name of MANAGED_SKILLS) {
      const packaged = join(pkg, "skills", name);
      const files = existsSync(packaged) ? readdirSync(packaged).sort() : [];
      const target = join(project, base, "skills", name);
      if (
        !sync.updated?.includes(name) ||
        !files.includes("SKILL.md") ||
        JSON.stringify(readdirSync(target).sort()) !== JSON.stringify(files) ||
        files.some(
          (file) => !readFileSync(join(target, file)).equals(readFileSync(join(packaged, file))),
        )
      ) {
        throw new Error(`packaged skill sync differs: ${harness} ${name}`);
      }
    }
  }
  if (JSON.stringify(manifest.exports) !== JSON.stringify({ "./package.json": "./package.json" }))
    throw new Error("package must export only its metadata");
  if (existsSync(join(pkg, "dist", "chunks")) || existsSync(join(pkg, "dist", "types")))
    throw new Error("package must contain no API bundles or declarations");
  return {
    version: 1,
    ...context,
    packageVersion: manifest.version,
    archive: metadata.filename,
    archiveSha256: createHash("sha256").update(readFileSync(archive)).digest("hex"),
    cliVersion: version.stdout.trim(),
    SOURCE_DATE_EPOCH: env.SOURCE_DATE_EPOCH ?? null,
  };
}

if (isMain(import.meta.url)) {
  try {
    inspectPackage(process.env, resolve(dirname(fileURLToPath(import.meta.url)), ".."));
  } catch (error) {
    console.error("package-check: " + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
}
