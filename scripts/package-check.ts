// Inspect a built package without claiming that its source snapshot is an immutable commit.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { packagedDocs } from "./docs-check.ts";
import { isMain, run } from "./run.ts";

/** The TypeScript files below `directory`, which Pi and Pi Roam load as source. */
function extensionSources(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(entry.parentPath, entry.name));
}

function inspectPackage(env: Readonly<Record<string, string | undefined>>, root: string): void {
  const scratch = mkdtempSync(join(tmpdir(), "coordination-kit-package-check-"));
  let result: ReturnType<typeof checkPackage>;
  try {
    result = checkPackage(env, root, scratch);
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
  console.log(JSON.stringify(result));
}

function checkPackage(
  env: Readonly<Record<string, string | undefined>>,
  root: string,
  scratch: string,
) {
  const packed = spawnSync(
    "npm",
    ["pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", scratch],
    { cwd: root, encoding: "utf8" },
  );
  if (packed.status !== 0) {
    throw new Error(`package inspection failed: ${packed.stderr}`);
  }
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
  if (manifest.version !== readFileSync(join(root, "VERSION"), "utf8").trim()) {
    throw new Error("package version differs from VERSION");
  }
  // The plugin gives its version in each reply, and `check` and `status` warn when the kit has another one.
  for (const file of ["plugin.json", "package.json"]) {
    const plugin = readFileSync(join(pkg, "extensions/pi-roam", file), "utf8");
    if ((JSON.parse(plugin) as { version: string }).version !== manifest.version) {
      throw new Error(`extensions/pi-roam/${file} version differs from VERSION`);
    }
  }
  for (const doc of packagedDocs(root)) {
    if (!existsSync(join(pkg, doc))) {
      throw new Error(`package ${doc} is missing`);
    }
  }
  if (existsSync(join(pkg, "docs", "work"))) {
    throw new Error("package must not contain docs/work");
  }
  // Not in `root`: as a workspace it hands the command to its own copy of the kit.
  const outside = { cwd: scratch, encoding: "utf8" } as const;
  const version = spawnSync(process.execPath, [join(pkg, "dist/cli.js"), "--version"], outside);
  if (version.status !== 0 || version.stdout.trim() !== manifest.version) {
    throw new Error("package CLI version differs from package.json");
  }
  for (const file of ["dist/connect.js", "dist/grok.js", "dist/vibe.js"]) {
    if (!existsSync(join(pkg, file))) {
      throw new Error(`package ${file} is missing`);
    }
  }
  for (const harness of ["pi", "pi-roam"]) {
    const extension = spawnSync(
      process.execPath,
      [join(pkg, "dist/cli.js"), "harness", "extension", harness],
      outside,
    );
    const path = extension.stdout.trim();
    if (extension.status !== 0 || dirname(dirname(path)) !== pkg || !existsSync(path)) {
      throw new Error(`package harness extension ${harness} is not a packaged file`);
    }
  }
  for (const file of extensionSources(join(pkg, "extensions"))) {
    for (const [, path] of readFileSync(file, "utf8").matchAll(
      /^import\b[^;]*?from\s*"(\.[^"]+)"/gms,
    )) {
      if (!existsSync(resolve(dirname(file), path!))) {
        throw new Error(
          `package ${file.slice(pkg.length + 1)} imports ${path}, which is not packaged`,
        );
      }
    }
  }
  if (JSON.stringify(manifest.exports) !== JSON.stringify({ "./package.json": "./package.json" })) {
    throw new Error("package must export only its metadata");
  }
  if (existsSync(join(pkg, "dist", "chunks")) || existsSync(join(pkg, "dist", "types"))) {
    throw new Error("package must contain no API bundles or declarations");
  }
  return {
    version: 1,
    kind: "snapshot-package-inspection",
    immutableCommitClaim: false,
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
    console.error(`package-check: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
