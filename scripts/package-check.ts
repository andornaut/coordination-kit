// Pack the built package and inspect the archive: version, bin, files and a self-contained CLI.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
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

function inspectPackage(root: string): void {
  const proof = mkdtempSync(join(tmpdir(), "workspace-kit-package-check-"));
  try {
    const packed = spawnSync(
      "npm",
      ["pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", proof],
      { cwd: root, encoding: "utf8" },
    );
    if (packed.status !== 0) {
      throw new Error(`npm pack failed: ${packed.stderr}`);
    }
    const [metadata] = JSON.parse(packed.stdout) as [{ filename: string }];
    const extracted = join(proof, "unpacked");
    mkdirSync(extracted);
    const untar = spawnSync("tar", ["-xzf", join(proof, metadata.filename), "-C", extracted]);
    if (untar.status !== 0) {
      throw new Error("archive extraction failed");
    }
    const pkg = join(extracted, "package");
    const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) as {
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
    if (manifest.exports !== undefined) {
      throw new Error("package must not export modules");
    }
    if (manifest.dependencies !== undefined) {
      throw new Error("package must not declare runtime dependencies");
    }
    const shipped = files(pkg);
    const expected = ["README.md", "dist/cli.js", "package.json"];
    if (JSON.stringify(shipped) !== JSON.stringify(expected)) {
      throw new Error(`package files differ: ${shipped.join(", ")}`);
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
      JSON.stringify({ archive: metadata.filename, files: shipped, version: manifest.version }),
    );
  } finally {
    rmSync(proof, { force: true, recursive: true });
  }
}

try {
  inspectPackage(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
} catch (error) {
  console.error(`package-check: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
