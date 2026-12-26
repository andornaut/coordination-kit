// The copy of the kit that a root pins: `init` of a newer release installs itself in a root that
// starts sessions, because hooks and AGENTS.md name the path of the CLI, and replaces an older copy in
// any root.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { command } from "../../core/cli/command.ts";
import { installedCopy, PACKAGE } from "../../core/cli/installed.ts";
import type { Io } from "../../core/cli/io.ts";
import { isRelease, olderVersion } from "../../core/cli/version.ts";
import type { LaunchConfig } from "../../core/configuration/launch.ts";
import { type Layout, loadLayout } from "../../core/configuration/layout.ts";
import type { GitRunner } from "../../core/git.ts";
import { isRecord, type Json } from "../../core/validate.ts";
import { type LaunchPorts, normaliseCrewList, whileStopped } from "../../launch/index.ts";
import { readRegistry } from "../../registry/store.ts";
import { ReasonedStoreError } from "../../store/types.ts";
import { errorMessage } from "../args.ts";
import { crewList } from "../crewList.ts";
import type { File, Kit } from "./initText.ts";
import { ignore } from "./scaffold.ts";

/** What `init` takes from outside the process, which tests replace. */
export interface InitPorts {
  /** The version of the running copy. */
  readonly version: string;
  readonly install: (root: string, env: NodeJS.ProcessEnv) => void;
  readonly launch: LaunchPorts;
}

/** What `init` installs: the archive that package.json is to name, or null when it names the version. */
interface PinPlan {
  readonly archive: string | null;
  /** The version it replaces, or null without one. */
  readonly from: string | null;
}

/** The version that a package.json entry names: the archive of a release, or an exact version. */
const namedVersion = (spec: unknown): string | null =>
  /(?:^|\/v)(\d+\.\d+\.\d+)(?:$|\/[^/]+\.tgz$)/.exec(String(spec))?.[1] ?? null;

function readPackage(root: string): Json {
  const path = join(root, "package.json");
  if (!existsSync(path)) {
    return {};
  }
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    value = undefined;
  }
  if (!isRecord(value)) {
    throw new ReasonedStoreError("config-invalid", "package.json is not a JSON object");
  }
  return value;
}

/**
 * What the copy `entry` of version `running` is to install at `root`, or null for nothing: always for
 * the root's own copy and a CLI run from source. Without `launch` it only replaces an older copy.
 */
function planPin(
  root: string,
  { entry, launch, running }: { entry: string | undefined; launch: boolean; running: string },
): PinPlan | null {
  const { dependencies, devDependencies } = readPackage(root);
  const named: Json = { ...(devDependencies as Json), ...(dependencies as Json) };
  if (named["@andornaut/workspace-kit"] !== undefined) {
    throw new ReasonedStoreError(
      "workspace-kit-merged",
      "Workspace Kit is part of Coordination Kit now: move its settings to the launch key of " +
        "coordination-kit.json and remove @andornaut/workspace-kit from package.json",
    );
  }
  const copy = installedCopy(root);
  const own =
    copy !== undefined &&
    entry !== undefined &&
    existsSync(copy.cli) &&
    realpathSync(copy.cli) === realpathSync(entry);
  if (own || !isRelease(running) || (copy === undefined && !launch)) {
    return null;
  }
  const archive =
    `https://github.com/andornaut/coordination-kit/releases/download/v${running}/` +
    `coordination-kit-${running}.tgz`;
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
      `package.json names version ${from}, newer than this one, ${running}: run npm ci first`,
    );
  }
  return { archive: named[PACKAGE] === undefined ? archive : null, from: null };
}

/** Install what the package.json at `root` names. */
export function npmInstall(root: string, env: NodeJS.ProcessEnv): void {
  // npx passes its own options to its children.
  const own = { ...env };
  delete own.npm_config_legacy_peer_deps;
  const { error, status } = spawnSync(
    "npm",
    [
      ...["install", "--prefix", root, "--include=dev", "--strict-peer-deps", "--ignore-scripts"],
      ...["--no-audit", "--no-fund"],
    ],
    // Standard output holds only the report.
    { cwd: root, env: own, stdio: ["ignore", 2, 2] },
  );
  if (error !== undefined || status !== 0) {
    throw new Error(
      error === undefined
        ? `npm install failed with exit ${status}; its message is above`
        : `npm did not run: ${error.message}`,
    );
  }
}

/** The package.json `text`, or a new one, that names `archive` where it named the kit before. */
function withArchive(text: string | undefined, archive: string): string {
  const metadata = (text === undefined ? { private: true } : JSON.parse(text)) as Json;
  const { dependencies } = metadata;
  const field =
    isRecord(dependencies) && dependencies[PACKAGE] !== undefined
      ? "dependencies"
      : "devDependencies";
  const entries = Object.entries({ ...(metadata[field] as Json), [PACKAGE]: archive });
  metadata[field] = Object.fromEntries(
    entries.toSorted(([left], [right]) => (left < right ? -1 : 1)),
  );
  const indent = /^[ \t]+(?=")/mu.exec(text ?? "")?.[0] ?? 2;
  return `${JSON.stringify(metadata, null, indent)}\n`;
}

/** Install `plan` with `install`, and return the changed files. A failure leaves them as they were. */
function applyPin(root: string, { archive }: PinPlan, install: () => void): File[] {
  const paths = ["package.json", "package-lock.json"].map((name) => join(root, name));
  const before = paths.map((path) => (existsSync(path) ? readFileSync(path) : undefined));
  try {
    // npm refuses a Delivery Kit that does not accept the kit only for what package.json names. Given
    // the archive as an argument, it removes Delivery Kit and succeeds.
    if (archive !== null) {
      writeFileSync(paths[0]!, withArchive(before[0]?.toString(), archive));
    }
    install();
  } catch (error) {
    paths.forEach((path, index) => {
      const content = before[index];
      if (content === undefined) {
        rmSync(path, { force: true });
      } else {
        writeFileSync(path, content);
      }
    });
    throw new Error(`${errorMessage(error)}; package.json and package-lock.json are as they were`, {
      cause: error,
    });
  }
  return paths.flatMap((path, index) => {
    const content = before[index];
    if (!existsSync(path) || content?.equals(readFileSync(path)) === true) {
      return [];
    }
    return [{ action: content === undefined ? "create" : "update", path }];
  });
}

/** The crew list of an existing root, as the launch code reads it. */
function launchCrews(env: NodeJS.ProcessEnv, layout: Layout) {
  const all = { addresses: [], harness: undefined };
  return normaliseCrewList(crewList(layout, readRegistry(layout), env, all));
}

/**
 * Plan the installation of the running copy at `repo`, which refuses before anything is written.
 * `launch` is the root's `launch` key, or `wanted` when this init adds it. The result installs, and
 * returns what it did with an `io` whose entry is the root's own copy, so that sections name that one.
 */
export function pinning(
  io: Io,
  git: GitRunner,
  repo: string,
  launch: LaunchConfig | "wanted" | undefined,
  ports: InitPorts,
): () => { readonly at: Io; readonly kit: Kit | null } {
  const options = { entry: io.entry, launch: launch !== undefined, running: ports.version };
  const plan = planPin(repo, options);
  const own = (): Io => {
    const copy = installedCopy(repo);
    return copy === undefined ? io : { ...io, entry: copy.cli };
  };
  if (plan === null) {
    return () => ({ at: own(), kit: null });
  }
  return () => {
    const install = () => applyPin(repo, plan, () => ports.install(repo, io.env));
    const upgrades = plan.from !== null && typeof launch === "object";
    const files = upgrades
      ? whileStopped(
          { env: io.env, ...ports.launch },
          launchCrews(io.env, loadLayout(repo)),
          launch,
          install,
        )
      : install();
    const at = own();
    const kit = {
      files: [...files, ...ignore(git, repo, "node_modules/", "/node_modules/")],
      from: plan.from,
      next: upgrades ? command(at.entry, repo, "crew start") : null,
      to: installedCopy(repo)?.version ?? ports.version,
    };
    return { at, kit };
  };
}
