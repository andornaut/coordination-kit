import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, type Handler, type Io } from "../../core/cli/io.ts";
import { fsyncDirectory, writeDurable } from "../../core/files/durable.ts";
import { withLock } from "../../core/files/lock.ts";
import { systemGit } from "../../core/git.ts";
import { isObject } from "../../core/validate.ts";
import { errorMessage, parseOptions, required, Usage } from "../args.ts";
import { SKILL_DIRECTORIES } from "../managedSkills.ts";
import { ensureProjectDirectory, isIgnored, projectRoot } from "./init.ts";
import {
  type ArchiveFile,
  archiveFiles,
  digest,
  regularBytes,
  SHA256,
  SOURCE_COMMIT,
} from "./toolArchive.ts";

export const TOOLS_INSTALL_OPTIONS = { archives: { type: "string" } } as const;

const PIN_FILE = "tool-pins.json";
const SCOPE = "node_modules/@andornaut";
const CACHE = ".ck-tools";
const TOOLS = ["coordination-kit", "delivery-kit"] as const;
type Tool = (typeof TOOLS)[number];

interface Pin {
  readonly name: Tool;
  readonly archive: string;
  readonly sha256: string;
  readonly sourceCommit: string;
  readonly version: string;
}

interface Verified {
  readonly archive: Buffer;
  readonly files: ReadonlyMap<string, ArchiveFile>;
  readonly pin: Pin;
}

function parse(bytes: Buffer): unknown {
  return JSON.parse(bytes.toString("utf8")) as unknown;
}

function readPins(bytes: Buffer): Pin[] {
  const lock = parse(bytes);
  if (
    !isObject(lock) ||
    lock.schema !== 1 ||
    Object.keys(lock).sort().join(",") !== "packages,schema" ||
    !isObject(lock.packages) ||
    !Object.hasOwn(lock.packages, "@andornaut/coordination-kit")
  ) {
    throw new Error("invalid tool-pins.json schema or missing Coordination Kit pin");
  }
  const pins = Object.entries(lock.packages).map(([key, value]) => {
    const name = TOOLS.find((tool) => key === `@andornaut/${tool}`);
    if (
      name === undefined ||
      !isObject(value) ||
      Object.keys(value).sort().join(",") !== "archive,sha256,sourceCommit,version" ||
      typeof value.version !== "string" ||
      !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value.version) ||
      value.archive !== `${name}-${value.version}.tgz` ||
      typeof value.sha256 !== "string" ||
      !SHA256.test(value.sha256) ||
      typeof value.sourceCommit !== "string" ||
      !SOURCE_COMMIT.test(value.sourceCommit)
    ) {
      throw new Error("invalid archive tool pin");
    }
    return {
      archive: value.archive,
      name,
      sha256: value.sha256,
      sourceCommit: value.sourceCommit,
      version: value.version,
    };
  });
  return pins.sort((a, b) => TOOLS.indexOf(a.name) - TOOLS.indexOf(b.name));
}

function verify(pin: Pin, archive: Buffer): Verified {
  if (digest(archive) !== pin.sha256) {
    throw new Error(`${pin.archive}: archive SHA-256 mismatch`);
  }
  const files = archiveFiles(archive);
  const manifest = files.get("package.json");
  const source = files.get("SOURCE_COMMIT");
  const value = manifest === undefined ? null : parse(manifest.bytes);
  if (
    !isObject(value) ||
    value.name !== `@andornaut/${pin.name}` ||
    value.version !== pin.version ||
    source?.bytes.toString() !== `${pin.sourceCommit}\n` ||
    !files.has("dist/cli.js") ||
    (pin.name === "delivery-kit" && !files.has("adapters/coordination-kit.mjs"))
  ) {
    throw new Error(`${pin.archive}: package identity or entry points mismatch`);
  }
  return { archive, files, pin };
}

function assertDirectory(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat !== undefined && !stat.isDirectory()) {
    throw new Error(`${path}: expected a directory`);
  }
}

function inspectTree(root: string, files: ReadonlyMap<string, ArchiveFile>, durable = false): void {
  const expected = new Set(files.keys());
  const directories = new Set<string>();
  for (const path of expected) {
    for (let parent = dirname(path); parent !== "."; parent = dirname(parent)) {
      directories.add(parent);
    }
  }
  function walk(directory: string) {
    if (!lstatSync(directory).isDirectory()) {
      throw new Error(`${directory}: unexpected entry`);
    }
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const member = relative(root, path);
      if (entry.isDirectory() && directories.has(member)) {
        walk(path);
      } else {
        const file = files.get(member);
        if (
          !entry.isFile() ||
          file === undefined ||
          !regularBytes(path).equals(file.bytes) ||
          (lstatSync(path).mode & 0o777) !== file.mode
        ) {
          throw new Error(`${path}: installed file differs from its verified archive`);
        }
        expected.delete(member);
      }
    }
    if (durable) {
      fsyncDirectory(directory);
    }
  }
  walk(root);
  if (expected.size > 0) {
    throw new Error(`${root}: installed files are missing`);
  }
}

function placement(pin: Pick<Pin, "name" | "sha256">): string {
  return join(CACHE, pin.name, pin.sha256, "package");
}

function installed(scope: string, name: Tool): string | null {
  const target = join(scope, name);
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (stat === undefined) {
    return null;
  }
  if (!stat.isSymbolicLink()) {
    throw new Error(`${target}: existing installation is not archive-managed`);
  }
  const link = readlinkSync(target);
  const sha256 = link.split("/")[2];
  if (sha256 === undefined || !SHA256.test(sha256) || link !== placement({ name, sha256 })) {
    throw new Error(`${target}: existing installation is not archive-managed`);
  }
  const content = join(scope, link);
  assertDirectory(join(scope, CACHE, name));
  assertDirectory(dirname(content));
  const archive = regularBytes(join(dirname(content), "archive.tgz"));
  if (digest(archive) !== sha256) {
    throw new Error(`${target}: installed archive digest mismatch`);
  }
  inspectTree(content, archiveFiles(archive));
  return link;
}

function stage(scope: string, tool: Verified): void {
  const { archive, files, pin } = tool;
  const content = join(scope, placement(pin));
  const release = dirname(content);
  const parent = dirname(release);
  ensureProjectDirectory(parent);
  if (lstatSync(release, { throwIfNoEntry: false }) !== undefined) {
    assertDirectory(release);
    if (!regularBytes(join(release, "archive.tgz")).equals(archive)) {
      throw new Error(`${release}: cached archive differs`);
    }
    inspectTree(content, files);
    return;
  }
  const scratch = mkdtempSync(join(parent, ".install-"));
  try {
    const tree = join(scratch, "package");
    mkdirSync(tree);
    for (const [path, { bytes, mode }] of files) {
      const target = join(tree, path);
      mkdirSync(dirname(target), { recursive: true });
      writeDurable(target, bytes, { exclusive: true, mode });
    }
    writeDurable(join(scratch, "archive.tgz"), archive, { exclusive: true });
    inspectTree(tree, files, true);
    fsyncDirectory(scratch);
    renameSync(scratch, release);
    fsyncDirectory(parent);
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
}

function select(scope: string, pin: Pin, previous: string | null): boolean {
  const target = join(scope, pin.name);
  const link = placement(pin);
  if (previous === link) {
    return false;
  }
  if (previous === null) {
    symlinkSync(link, target);
  } else {
    const temporary = join(scope, `.select-${randomBytes(8).toString("hex")}`);
    symlinkSync(link, temporary);
    try {
      if (readlinkSync(target) !== previous) {
        throw new Error(`${target}: installation changed`);
      }
      renameSync(temporary, target);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
  fsyncDirectory(scope);
  return true;
}

function rejectNpmPin(root: string, name: Tool): void {
  const key = `@andornaut/${name}`;
  const sections = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
  for (const filename of ["package.json", "package-lock.json", "npm-shrinkwrap.json"]) {
    const path = join(root, filename);
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) {
      continue;
    }
    const value = parse(regularBytes(path));
    if (!isObject(value)) {
      throw new Error(`${filename}: invalid npm metadata`);
    }
    if (
      sections.some((section) => isObject(value[section]) && Object.hasOwn(value[section], key)) ||
      (isObject(value.packages) && Object.hasOwn(value.packages, `node_modules/${key}`))
    ) {
      throw new Error(`${filename}: ${key} is npm-managed`);
    }
  }
}

function refreshSkills(io: Io, root: string, cli: string) {
  return Object.entries(SKILL_DIRECTORIES).flatMap(([harness, directory]) => {
    const base = join(root, directory, "skills");
    if (
      !lstatSync(join(root, directory), { throwIfNoEntry: false })?.isDirectory() ||
      !lstatSync(base, { throwIfNoEntry: false })?.isDirectory()
    ) {
      return [];
    }
    const path = join(base, ".coordination-kit.json");
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) {
      return [];
    }
    const child = spawnSync(
      process.execPath,
      [cli, "--root", root, "skills", "sync", "--harness", harness],
      { cwd: root, encoding: "utf8", env: io.env, timeout: 30_000 },
    );
    let result: unknown;
    try {
      result = JSON.parse(child.stdout || "null");
    } catch {
      result = null;
    }
    if (
      isObject(result) &&
      result.harness === harness &&
      ((child.status === EXIT_OK && result.status === "synced") ||
        (child.status === EXIT_INVALID && result.status === "conflict"))
    ) {
      return [result];
    }
    return [{ harness, manifest: relative(root, path), status: "failed" }];
  });
}

export const toolsInstall: Handler = (io, root, args) => {
  try {
    const { values } = parseOptions(TOOLS_INSTALL_OPTIONS, args);
    const archiveDirectory = required(values, "archives");
    if (archiveDirectory.trim() === "") {
      throw new Usage("--archives must name a local directory");
    }
    const archives = resolve(io.cwd, archiveDirectory);
    const git = systemGit(io.env);
    const repo = io.externalRoot ?? projectRoot(git, root);
    const pinPath = join(repo, PIN_FILE);
    const pins = regularBytes(pinPath);
    const tools = readPins(pins).map((pin) =>
      verify(pin, regularBytes(join(archives, pin.archive))),
    );
    const scope = join(repo, SCOPE);
    if (io.externalRoot === undefined && git(repo, ["ls-files", "--", "node_modules"]) !== "") {
      throw new Error("node_modules contains tracked files");
    }
    if (io.externalRoot === undefined && !isIgnored(git, repo, "node_modules/")) {
      throw new Error("node_modules is not ignored. Add /node_modules/ to .gitignore and retry");
    }
    for (const { pin } of tools) {
      rejectNpmPin(repo, pin.name);
    }
    const directories = [join(repo, "node_modules"), scope, join(scope, CACHE)];
    for (const directory of directories) {
      assertDirectory(directory);
    }
    for (const { pin } of tools) {
      installed(scope, pin.name);
    }
    for (const directory of directories) {
      ensureProjectDirectory(directory);
    }
    const { installation, skills } = withLock(
      scope,
      () => {
        if (!regularBytes(pinPath).equals(pins)) {
          throw new Error("tool pins changed during install");
        }
        for (const { pin } of tools) {
          rejectNpmPin(repo, pin.name);
        }
        const existing = tools.map(({ pin }) => installed(scope, pin.name));
        for (const tool of tools) {
          stage(scope, tool);
        }
        if (!regularBytes(pinPath).equals(pins)) {
          throw new Error("tool pins changed during install");
        }
        if (tools.some(({ pin }, index) => installed(scope, pin.name) !== existing[index])) {
          throw new Error("installed tool changed during staging");
        }
        const installation = tools.map(({ pin }, index) => ({
          ...pin,
          changed: select(scope, pin, existing[index]!),
          path: join(SCOPE, pin.name),
        }));
        const cli = join(scope, placement(tools[0]!.pin), "dist", "cli.js");
        return {
          installation,
          skills: io.externalRoot === undefined ? refreshSkills(io, repo, cli) : [],
        };
      },
      { nonBlocking: true, readOnly: true },
    );
    io.out(`${JSON.stringify({ installation, schema: 1, skills })}\n`);
    return skills.every(({ status }) => status === "synced") ? EXIT_OK : EXIT_INVALID;
  } catch (error) {
    io.err(`coordination-kit: ${errorMessage(error)}\n`);
    return error instanceof Usage ? EXIT_USAGE : EXIT_INVALID;
  }
};
