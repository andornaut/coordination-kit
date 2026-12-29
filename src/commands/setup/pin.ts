// The copy of the kit that a root pins: `init` of a release installs itself where package.json
// names the kit and has no copy as new. It adds itself to no other project.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";

import { predatesCommand, usesCommand } from "../../../extensions/pi-roam/root.ts";
import { installedCopy, PACKAGE } from "../../core/cli/installed.ts";
import type { Io } from "../../core/cli/io.ts";
import { isRelease, olderVersion } from "../../core/cli/version.ts";
import { CONFIG_FILE_NAME } from "../../core/configuration/layout.ts";
import { errorMessage } from "../../core/errors.ts";
import { writeDurable } from "../../core/files/durable.ts";
import type { GitRunner } from "../../core/git.ts";
import { isRecord, type Json } from "../../core/validate.ts";
import { deliveryKitProblem, type SystemPorts, whileReplaceable } from "../../launch/index.ts";
import { ReasonedStoreError } from "../../store/types.ts";
import type { File, Kit } from "./initText.ts";
import { assertIgnored } from "./scaffold.ts";

/** What `init` takes from outside the process, which tests replace. */
export interface InitPorts {
  /** The version of the running copy. */
  readonly version: string;
  readonly install: (root: string, env: NodeJS.ProcessEnv) => void;
  readonly launch: SystemPorts;
}

/**
 * What `init` installs: the archive that package.json is to name, or null when it names the
 * version.
 */
interface PinPlan {
  readonly archive: string | null;
  /** The version it replaces, or null without one. */
  readonly from: string | null;
}

/** What package.json is to say of each package. */
type Packages = Readonly<Record<string, unknown>>;

/** The version that a package.json entry names: the archive of a release, or an exact version. */
const namedVersion = (spec: unknown): string | null =>
  /(?:^|\/v)(\d+\.\d+\.\d+)(?:$|\/[^/]+\.tgz$)/.exec(String(spec))?.[1] ?? null;

interface PackageState {
  readonly content: Buffer | undefined;
  readonly gid: number | undefined;
  readonly mode: number | undefined;
  readonly uid: number | undefined;
}

/** Read one package file without following a symlink, or refuse a non-regular entry. */
function packageState(path: string): PackageState {
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (found === undefined) {
    return { content: undefined, gid: undefined, mode: undefined, uid: undefined };
  }
  if (!found.isFile()) {
    throw new ReasonedStoreError(
      "path-conflict",
      `${basename(path)} is not a regular file: replace it with a regular file`,
    );
  }
  return {
    content: readFileSync(path),
    gid: found.gid,
    mode: found.mode & 0o777,
    uid: found.uid,
  };
}

function readPackage(root: string): Json {
  const { content } = packageState(join(root, "package.json"));
  if (content === undefined) {
    return {};
  }
  let value: unknown;
  try {
    value = JSON.parse(content.toString("utf8"));
  } catch {
    value = undefined;
  }
  if (!isRecord(value)) {
    throw new ReasonedStoreError("config-invalid", "package.json is not a JSON object");
  }
  return value;
}

function packageDependencies(field: string, value: unknown): Json {
  if (value === undefined) {
    return {};
  }
  if (!isRecord(value)) {
    throw new ReasonedStoreError("config-invalid", `package.json ${field} must be an object`);
  }
  return value;
}

/** The packages that the package.json at `root` names, with what it says of each. */
function namedPackages(root: string): Json {
  const { dependencies, devDependencies } = readPackage(root);
  return {
    ...packageDependencies("devDependencies", devDependencies),
    ...packageDependencies("dependencies", dependencies),
  };
}

/** Whether the package.json at `root` names Delivery Kit. */
export const namesDeliveryKit = (root: string): boolean =>
  namedPackages(root)[DELIVERY_KIT] !== undefined;

/** Whether the package.json at `root` names Delivery Kit, or its node_modules has it. */
const hasDeliveryKit = (root: string): boolean =>
  namesDeliveryKit(root) || existsSync(join(root, "node_modules", DELIVERY_KIT));

/**
 * Whether the package.json at `root` names the kit although the root uses the user's command. Delivery Kit
 * calls that copy, which hands over to the command.
 */
export const unusedPin = (root: string): boolean =>
  usesCommand(root) && namedPackages(root)[PACKAGE] !== undefined && !hasDeliveryKit(root);

/** Whether the root uses the user's command and its Delivery Kit has no copy to call that knows this setting. */
export function lacksCopy(root: string): boolean {
  const cli = join(root, "node_modules", PACKAGE, "dist/cli.js");
  return usesCommand(root) && hasDeliveryKit(root) && (!existsSync(cli) || predatesCommand(cli));
}

const DELIVERY_KIT = "@andornaut/delivery-kit";

/** Whether `root` is the checkout of the kit itself, into which npm cannot install the kit. */
export const isKitCheckout = (root: string): boolean => readPackage(root).name === PACKAGE;

/** The archive of the release `version`. */
export const releaseArchive = (version: string): string =>
  `https://github.com/andornaut/coordination-kit/releases/download/v${version}/` +
  `coordination-kit-${version}.tgz`;

/**
 * What the copy `entry` of version `running` is to install at `root`, or null for nothing: always
 * for the root's own copy, a CLI run from source, a root whose package.json does not name the kit and one
 * that uses the user's command.
 */
function planPin(
  root: string,
  { entry, running }: { entry: string | undefined; running: string },
): PinPlan | null {
  const named = namedPackages(root);
  const copy = installedCopy(root);
  const own =
    copy !== undefined &&
    entry !== undefined &&
    existsSync(copy.cli) &&
    realpathSync(copy.cli) === realpathSync(entry);
  if (own || !isRelease(running) || named[PACKAGE] === undefined || usesCommand(root)) {
    return null;
  }
  const archive = releaseArchive(running);
  const from = copy === undefined ? namedVersion(named[PACKAGE]) : copy.version;
  if (from !== null && olderVersion(from, running)) {
    return { archive, from };
  }
  if (copy !== undefined) {
    return null;
  }
  if (from !== null && olderVersion(running, from)) {
    throw new ReasonedStoreError(
      "kit-newer",
      "package.json names a newer Coordination Kit version than the running copy: run npm ci first",
    );
  }
  return { archive: null, from: null };
}

/** Install what the package.json at `root` names. */
export function npmInstall(root: string, env: NodeJS.ProcessEnv): void {
  const { error, signal, status } = spawnSync(
    "npm",
    [
      ...["install", "--prefix", root, "--include=dev", "--ignore-scripts"],
      ...["--no-audit", "--no-fund"],
    ],
    // Standard output holds only the report.
    { cwd: root, env, stdio: ["ignore", 2, 2] },
  );
  if (error !== undefined || status !== 0) {
    throw new Error(
      error === undefined
        ? `npm install failed with ${signal ?? `exit ${status}`}; its message is above`
        : `npm did not run: ${error.message}`,
    );
  }
}

/** The package.json `text` that names `packages`, each where it named it before. */
function withPackages(text: string, packages: Packages): string {
  const metadata = JSON.parse(text) as Json;
  for (const [name, spec] of Object.entries(packages)) {
    const { dependencies } = metadata;
    const field =
      isRecord(dependencies) && dependencies[name] !== undefined
        ? "dependencies"
        : "devDependencies";
    const entries = Object.entries({ ...(metadata[field] as Json), [name]: spec });
    metadata[field] = Object.fromEntries(
      entries.toSorted(([left], [right]) => (left < right ? -1 : 1)),
    );
  }
  const indent = /^[ \t]+(?=")/mu.exec(text)?.[0] ?? 2;
  return `${JSON.stringify(metadata, null, indent)}\n`;
}

/** Restore one package file and verify its type, bytes, mode and ownership. */
function restorePackage(path: string, before: PackageState): void {
  if (before.content === undefined) {
    rmSync(path, { force: true });
    if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) {
      throw new Error(`${basename(path)} remains after restoration`);
    }
    return;
  }
  writeDurable(path, before.content, {
    mode: before.mode!,
    owner: { gid: before.gid!, uid: before.uid! },
  });
  const found = lstatSync(path);
  if (
    !found.isFile() ||
    (found.mode & 0o777) !== before.mode ||
    !readFileSync(path).equals(before.content)
  ) {
    throw new Error(`${basename(path)} was not restored`);
  }
  if (found.uid !== before.uid || found.gid !== before.gid) {
    throw new Error(`${basename(path)} ownership was not restored`);
  }
}

/**
 * Name `packages` in package.json, run `install`, and return the changed files. A failure restores their
 * bytes, modes and ownership, or reports that restoration failed.
 */
function applyPin(root: string, packages: Packages, install: () => void): File[] {
  const paths = ["package.json", "package-lock.json"].map((name) => join(root, name));
  const before = paths.map(packageState);
  try {
    if (Object.keys(packages).length > 0) {
      const current = before[0]!;
      if (current.content === undefined) {
        throw new Error("package.json disappeared before installation");
      }
      writeDurable(paths[0]!, withPackages(current.content.toString(), packages), {
        mode: current.mode!,
        owner: { gid: current.gid!, uid: current.uid! },
      });
    }
    install();
    const after = paths.map(packageState);
    for (const [index, path] of paths.entries()) {
      if (before[index]!.content !== undefined && after[index]!.content === undefined) {
        throw new Error(`${basename(path)} is missing after npm install`);
      }
    }
    return paths.flatMap((path, index) => {
      const previous = before[index]!.content;
      const current = after[index]!.content;
      if (current === undefined || previous?.equals(current) === true) {
        return [];
      }
      return [{ action: previous === undefined ? "create" : "update", path }];
    });
  } catch (error) {
    try {
      paths.forEach((path, index) => restorePackage(path, before[index]!));
    } catch (restoration) {
      throw new Error(
        `${errorMessage(error)}; package restoration failed: ${errorMessage(restoration)}`,
        { cause: restoration },
      );
    }
    if (error instanceof ReasonedStoreError) {
      throw error;
    }
    throw new Error(`${errorMessage(error)}; package.json and package-lock.json are as they were`, {
      cause: error,
    });
  }
}

/**
 * The CLI that sections and commands of `root` name: its own copy, else `entry`, the one that runs.
 */
export const lastingEntry = (root: string, entry: string | undefined): string | undefined =>
  installedCopy(root)?.cli ?? entry;

/** Refuse `running` beside an installed Delivery Kit that it does not accept. */
function assertDeliveryKit(root: string, running: string): void {
  const found = deliveryKitProblem(root);
  if (found !== null && found.code !== "kit-missing") {
    const cause =
      found.code === "kit-unsupported" ? found.message : "its package.json cannot be read";
    // A refusal's reason has at most 260 characters, too few for the URLs.
    throw new ReasonedStoreError(
      found.code,
      `the installed Delivery Kit does not go with Coordination Kit ${running}: ${cause}. Run ` +
        "npm install --save-dev --ignore-scripts COORDINATION_KIT_URL DELIVERY_KIT_URL, then init",
    );
  }
}

/**
 * Plan the installation of the running copy at `repo`, which refuses before anything is written.
 * The result installs, and returns what it did.
 */
export function pinning(
  { entry, env }: Io,
  git: GitRunner,
  repo: string,
  ports: InitPorts,
): () => Kit | null {
  const plan = planPin(repo, { entry, running: ports.version });
  assertDeliveryKit(repo, ports.version);
  // Validate the lock file before the init lock as well. `applyPin` reads both files again.
  if (plan !== null) {
    packageState(join(repo, "package-lock.json"));
  }
  assertIgnored(git, repo, plan !== null);
  if (plan === null) {
    return () => null;
  }
  return () => {
    const install = () =>
      applyPin(repo, plan.archive === null ? {} : { [PACKAGE]: plan.archive }, () => {
        ports.install(repo, env);
        // Without node_modules, only the install shows which Delivery Kit package.json names.
        assertDeliveryKit(repo, ports.version);
      });
    const replaces = installedCopy(repo) !== undefined && existsSync(join(repo, CONFIG_FILE_NAME));
    const files = replaces ? whileReplaceable({ env, ...ports.launch }, repo, install) : install();
    return { files, from: plan.from, to: installedCopy(repo)?.version ?? ports.version };
  };
}

/** The package.json entry `spec` of the root `from` as `to` has it: the relative path of an archive changes. */
const specAt = (spec: unknown, from: string, to: string): unknown => {
  const path = /^file:(?![/~])(.+)$/u.exec(String(spec))?.[1];
  return path === undefined ? spec : `file:${relative(to, resolve(from, path))}`;
};

/**
 * Plan at `to` the kits that the package.json at `from` names, with the same archives, for a workspace that
 * moves there; null when it names no kit, or one that the workspace does not use. The result installs them
 * and returns the version.
 */
export function pinningOf(
  { env }: Pick<Io, "env">,
  from: string,
  to: string,
  ports: InitPorts,
): (() => string) | null {
  const named = namedPackages(from);
  if (named[PACKAGE] === undefined && named[DELIVERY_KIT] !== undefined) {
    throw new ReasonedStoreError(
      "kit-missing",
      "package.json names Delivery Kit without Coordination Kit, whose copy it calls: add that first",
    );
  }
  if (named[PACKAGE] === undefined || unusedPin(from)) {
    return null;
  }
  const packages = Object.fromEntries(
    [PACKAGE, DELIVERY_KIT].flatMap((name) =>
      named[name] === undefined ? [] : [[name, specAt(named[name], from, to)]],
    ),
  );
  const file = join(to, "package.json");
  // Both refuse what `applyPin` could not change.
  namedPackages(to);
  packageState(join(to, "package-lock.json"));
  return () => {
    if (packageState(file).content === undefined) {
      writeDurable(file, '{\n  "private": true\n}\n', { mode: 0o644 });
    }
    applyPin(to, packages, () => {
      ports.install(to, env);
      assertDeliveryKit(to, ports.version);
      if (!existsSync(installedCopy(to)?.cli ?? "")) {
        throw new Error("npm install added no Coordination Kit");
      }
    });
    return installedCopy(to)!.version ?? ports.version;
  };
}
