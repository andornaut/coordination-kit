// Inspect a built package without claiming that its source snapshot is an immutable commit.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isMain, node, run } from "./run.ts";
import { packagedDocs } from "./docs-check.ts";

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
    exports: Record<string, string | { types: string; import: string }>;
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
  // `join` installs the managed skills on a role's first binding, from the packaged assets.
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
    const init = cli({}, "init", "--project", "pkg");
    if (init.status !== 0) throw new Error(`packaged init failed: ${init.stderr}`);
    const joined = cli(session, "join", "pkg");
    const output =
      joined.status === 0 ? (JSON.parse(joined.stdout) as Record<string, unknown>) : {};
    const sync = output.skillSync as { status?: string; skills?: { path: string }[] } | undefined;
    if (joined.status !== 0 || sync?.status !== "synced") {
      throw new Error(`packaged join did not sync skills: ${harness} ${joined.stderr}`);
    }
    const installed = new Set(sync.skills?.map(({ path }) => path));
    for (const name of ["coordination-lifecycle", "coordination-session", "coordination-status"]) {
      const path = join(base, "skills", name, "SKILL.md");
      if (
        !installed.has(path) ||
        !readFileSync(join(project, path)).equals(
          readFileSync(join(pkg, "skills", name, "SKILL.md")),
        )
      ) {
        throw new Error(`packaged skill sync differs: ${harness} ${name}`);
      }
    }
  }
  for (const name of ["agent-cleanup", "coordination-work-review"]) {
    if (!existsSync(join(pkg, "skills", name, "SKILL.md"))) {
      throw new Error(`package skill ${name} is missing`);
    }
  }
  const modules = ["registry", "shared", "store"];
  const expectedExports = ["./package.json", ...modules.map((name) => `./build/${name}`)].sort();
  if (JSON.stringify(Object.keys(manifest.exports).sort()) !== JSON.stringify(expectedExports))
    throw new Error("package must export only explicit build APIs and metadata");
  if (manifest.exports["./package.json"] !== "./package.json")
    throw new Error("package metadata export differs");
  for (const name of modules) {
    const path = `./build/${name}`;
    const entry = manifest.exports[path];
    if (
      entry === undefined ||
      typeof entry === "string" ||
      entry.types !== `./dist/${name}.d.ts` ||
      entry.import !== `./dist/${name}.js` ||
      JSON.stringify(Object.keys(entry).sort()) !== JSON.stringify(["import", "types"]) ||
      !existsSync(join(pkg, entry.types)) ||
      !existsSync(join(pkg, entry.import))
    ) {
      throw new Error("package build API target differs: " + path);
    }
  }
  node(pkg, "--input-type=module", [
    "-e",
    "import { readRegistry, resolveConversation, updateRegistry, LockBusy } from '@andornaut/coordination-kit/build/registry'; " +
      "import * as shared from '@andornaut/coordination-kit/build/shared'; " +
      "if (![readRegistry, resolveConversation, updateRegistry].every(value => typeof value === 'function')) process.exit(1); " +
      "if (shared.LockBusy !== LockBusy) throw new Error('API subpaths must share module instances'); " +
      "if (['withClosedAdmission','closeRoleAdmissionV1','roleAdmissionLockIdV1','withRoleAdmissionV1']" +
      ".some(name => name in shared)) throw new Error('retired admission API');" +
      "if (['addressedRoles', 'gameRecipients', 'loadReportsConfig', 'validateReportsConfig'," +
      "'loadProjectConfig', 'validateProjectConfig'].some(name => name in shared))" +
      " throw new Error('delivery configuration is exported from shared');",
  ]);
  node(pkg, "--input-type=module", [
    "-e",
    "import * as api from '@andornaut/coordination-kit/build/store'; " +
      "if (['serveRoleClaudeChannelV1','inspectRoleWorkerV1','openRoleSuccessorV1','readRoleSuccessorRegistryV1'," +
      "'runRoleSuccessorV1','openRoleContinuation','selectRoleCutover','runRoleCutoverV1'," +
      "'recoverRoleIdentity','runCheckoutRebindV1','exportSince','storeExport','storeRetire'," +
      "'closeRequest','importRequest','setPolicyHold','releasePolicyHold'].some(name => name in api))" +
      " throw new Error('retired or internal API'); " +
      "import { Store, setHold, readRequests } from '@andornaut/coordination-kit/build/store'; " +
      "if (![Store, setHold, readRequests]" +
      ".every(value => typeof value === 'function')) process.exit(1);",
  ]);
  const consumer = join(scratch, "consumer");
  const scope = join(consumer, "node_modules", "@andornaut");
  mkdirSync(scope, { recursive: true });
  symlinkSync(pkg, join(scope, "coordination-kit"), "dir");
  const source = join(consumer, "consumer.mts");
  const consumerSource = `import {
  readRegistry, updateRegistry, RevisionConflict, type Registry,
} from "@andornaut/coordination-kit/build/registry";
import {
  holdLock, writeJsonDurable, type Clock, type LockHandle,
} from "@andornaut/coordination-kit/build/shared";
// @ts-expect-error Delivery Kit owns the full project configuration type.
import type { ProjectConfig } from "@andornaut/coordination-kit/build/shared";
// @ts-expect-error Delivery Kit owns the deploy mode.
import type { DeployMode } from "@andornaut/coordination-kit/build/shared";
// @ts-expect-error Delivery Kit owns gate steps.
import type { GateStep } from "@andornaut/coordination-kit/build/shared";
import { Store, setHold, type HoldResult } from "@andornaut/coordination-kit/build/store";
// @ts-expect-error Retired selected interface.
import type { RoleAdmissionV1 } from "@andornaut/coordination-kit/build/shared";
// @ts-expect-error Retired selected interface.
import type { RoleClosureV1 } from "@andornaut/coordination-kit/build/shared";
// @ts-expect-error Retired selected interface.
import type { RoleSuccessorProviderV1 } from "@andornaut/coordination-kit/build/store";
// @ts-expect-error Retired selected interface.
import type { RoleSuccessorRegistryV1 } from "@andornaut/coordination-kit/build/store";
// @ts-expect-error Retired selected interface.
import type { RoleSuccessorRequestV1 } from "@andornaut/coordination-kit/build/store";
// @ts-expect-error Retired selected interface.
import type { RoleClaudeStreamV1 } from "@andornaut/coordination-kit/build/store";
// @ts-expect-error Retired selected interface.
import type { RoleNativeProviderV1 } from "@andornaut/coordination-kit/build/store";
const revision: (registry: Registry) => number = registry => registry.revision;
// @ts-expect-error Registry declarations must preserve the numeric revision type.
const wrongRevision: (registry: Registry) => string = registry => registry.revision;
const clock: Clock = () => new Date(0);
const lock: (path: string) => LockHandle = (path) => holdLock(path);
const durable = (path: string) => writeJsonDurable(path, {});
const duplicate = (output: HoldResult): boolean => output.duplicate;
const set = setHold;
const open = (path: string): Store => Store.open(clock, path);
export { revision, wrongRevision, readRegistry, updateRegistry, RevisionConflict,
  lock, durable, duplicate, set, open };
`;
  writeFileSync(source, consumerSource);

  node(consumer, join(root, "node_modules/typescript-7/bin/tsc"), [
    "--noEmit",
    "--strict",
    "--module",
    "NodeNext",
    "--moduleResolution",
    "NodeNext",
    "--target",
    "ES2024",
    "--types",
    "node",
    "--typeRoots",
    join(root, "node_modules/@types"),
    source,
  ]);
  return {
    version: 1,
    ...context,
    packageVersion: manifest.version,
    archive: metadata.filename,
    archiveSha256: createHash("sha256").update(readFileSync(archive)).digest("hex"),
    cliVersion: version.stdout.trim(),
    nodeNextExports: {
      source: "extracted-package",
      canonicalSpecifiers: modules.map((name) => `@andornaut/coordination-kit/build/${name}`),
      classification: "node-build-operations-only",
      status: "passed",
    },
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
