// Inspect a package archive: version, bin, files, install pins and a self-contained CLI.
// Usage: node scripts/package-check.ts [ARCHIVE]. Without ARCHIVE it packs the built checkout,
// which has no SOURCE_COMMIT. ARCHIVE is a release archive, which must hold one.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** The module specifiers a bundle imports or re-exports, statically or dynamically. */
export function bundleSpecifiers(text: string): string[] {
  return [
    ...text.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/gmu),
    ...text.matchAll(/^\s*import\s*["']([^"']+)["']/gmu),
    ...text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/gu),
  ].map((match) => match[1] ?? "");
}

function files(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).replaceAll(sep, "/"))
    .sort();
}

/**
 * Relative Markdown link targets that do not resolve to a file in the package, as
 * `DOC: TARGET`. Fenced blocks and code spans are not read as links.
 */
function brokenLinks(pkg: string, docs: string[]): string[] {
  const broken = [];
  for (const doc of docs) {
    let fenced = false;
    for (const line of readFileSync(join(pkg, doc), "utf8").split("\n")) {
      if (/^\s*(```|~~~)/.test(line)) {
        fenced = !fenced;
        continue;
      }
      if (fenced) {
        continue;
      }
      for (const [, target = ""] of line.replaceAll(/`[^`]*`/g, "").matchAll(/\]\(([^)\s]+)\)/g)) {
        const path = target.split("#")[0] ?? "";
        if (!path || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(path)) {
          continue;
        }
        const resolved = resolve(dirname(join(pkg, doc)), path);
        if (!resolved.startsWith(`${pkg}${sep}`) || !existsSync(resolved)) {
          broken.push(`${doc}: ${target}`);
        }
      }
    }
  }
  return broken;
}

/** The docs that give the install command, which names the archive of the release. */
const PINNED = ["README.md", "docs/guides/getting-started.md"];

/** `DOC: REASON` for each of PINNED in PKG that does not name the archive of VERSION alone. */
function wrongPins(pkg: string, version: string): string[] {
  const pin = `/workspace-kit/releases/download/v${version}/workspace-kit-${version}.tgz`;
  return PINNED.flatMap((doc) => {
    const path = join(pkg, doc);
    const found = existsSync(path)
      ? [
          ...readFileSync(path, "utf8").matchAll(
            /\/workspace-kit\/releases\/download\/[^/\s]+\/workspace-kit-[^/\s]+?\.tgz/g,
          ),
        ].map(([url]) => url)
      : [];
    const other = found.filter((url) => url !== pin);
    return other.length ? [`${doc}: ${other.join(", ")}`] : found.length ? [] : [`${doc}: none`];
  });
}

/** Pack the built checkout at ROOT into DIRECTORY and return the archive's path. */
function pack(root: string, directory: string): string {
  const packed = spawnSync(
    "npm",
    ["pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", directory],
    { cwd: root, encoding: "utf8" },
  );
  if (packed.status !== 0) {
    throw new Error(`npm pack failed: ${packed.stderr}`);
  }
  const [metadata] = JSON.parse(packed.stdout) as [{ filename: string }];
  return join(directory, metadata.filename);
}

function inspectPackage(root: string, release?: string): void {
  const proof = mkdtempSync(join(tmpdir(), "workspace-kit-package-check-"));
  try {
    const archive = release ?? pack(root, proof);
    const extracted = join(proof, "unpacked");
    mkdirSync(extracted);
    const untar = spawnSync("tar", ["-xzf", archive, "-C", extracted]);
    if (untar.status !== 0) {
      throw new Error("archive extraction failed");
    }
    const pkg = join(extracted, "package");
    const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) as {
      files: string[];
      license?: string;
      version: string;
      bin?: Record<string, string>;
      exports?: unknown;
      dependencies?: unknown;
    };
    if (manifest.version !== readFileSync(join(root, "VERSION"), "utf8").trim()) {
      throw new Error("package version differs from VERSION");
    }
    if (JSON.stringify(manifest.bin) !== JSON.stringify({ "workspace-kit": "dist/cli.js" })) {
      throw new Error("package bin must be workspace-kit -> dist/cli.js");
    }
    if (manifest.license !== "MIT") {
      throw new Error("package license must be MIT");
    }
    if (manifest.exports !== undefined) {
      throw new Error("package must not export modules");
    }
    if (manifest.dependencies !== undefined) {
      throw new Error("package must not declare runtime dependencies");
    }
    // The docs are an explicit list; work records stay in the repository.
    const docs = manifest.files.filter((file) => file.endsWith(".md"));
    if (docs.some((file) => file.startsWith("docs/work/"))) {
      throw new Error("package must not list docs/work");
    }
    const shipped = files(pkg);
    // A release archive holds SOURCE_COMMIT, which the release build writes, and no other does.
    const listed = manifest.files.filter((file) => file !== "dist" && file !== "SOURCE_COMMIT");
    const expected = [
      ...listed,
      ...(release === undefined ? [] : ["SOURCE_COMMIT"]),
      "dist/cli.js",
      "package.json",
    ].sort();
    if (JSON.stringify(shipped) !== JSON.stringify(expected)) {
      throw new Error(`package files differ: ${shipped.join(", ")}`);
    }
    const broken = brokenLinks(pkg, docs);
    if (broken.length) {
      throw new Error(`packaged docs link outside the package: ${broken.join(", ")}`);
    }
    const pins = wrongPins(pkg, manifest.version);
    if (pins.length) {
      throw new Error(
        `install pins differ from workspace-kit-${manifest.version}.tgz: ${pins.join("; ")}`,
      );
    }
    if ((statSync(join(pkg, "dist/cli.js")).mode & 0o111) === 0) {
      throw new Error("dist/cli.js is not executable");
    }
    const outside = bundleSpecifiers(readFileSync(join(pkg, "dist/cli.js"), "utf8")).filter(
      (specifier) => !specifier.startsWith("node:"),
    );
    if (outside.length) {
      throw new Error(`dist/cli.js imports ${outside.join(", ")}`);
    }
    const help = spawnSync(process.execPath, [join(pkg, "dist/cli.js"), "--help"], {
      encoding: "utf8",
    });
    if (help.status !== 0 || !help.stdout.startsWith("Usage: workspace-kit COMMAND")) {
      throw new Error("packaged CLI help failed");
    }
    const version = spawnSync(process.execPath, [join(pkg, "dist/cli.js"), "--version"], {
      encoding: "utf8",
    });
    if (version.status !== 0 || version.stdout !== `${manifest.version}\n`) {
      throw new Error("packaged CLI --version failed");
    }
    console.log(
      JSON.stringify({ archive: basename(archive), files: shipped, version: manifest.version }),
    );
  } finally {
    rmSync(proof, { force: true, recursive: true });
  }
}

try {
  const [release] = process.argv.slice(2);
  inspectPackage(
    resolve(dirname(fileURLToPath(import.meta.url)), ".."),
    release === undefined ? undefined : resolve(release),
  );
} catch (error) {
  console.error(`package-check: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
