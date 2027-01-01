// The Coordination Kit root of a folder, and the CLI that serves a root. It imports nothing of Pi
// Roam, so a test can load it.
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  type Stats,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

/** How the user installs or upgrades the `coordination-kit` command. */
export const INSTALL_COMMAND =
  "take the newest version from https://github.com/andornaut/coordination-kit/releases/latest and run " +
  "npm install --global --ignore-scripts " +
  "https://github.com/andornaut/coordination-kit/releases/download/vVERSION/coordination-kit-VERSION.tgz";

/** The entry at `path`, or null only when absence is confirmed without a dangling parent. */
function lstatIfExists(path: string): Stats | null {
  const at = resolve(path);
  try {
    return lstatSync(at);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    const parent = dirname(at);
    if (parent === at || lstatIfExists(parent) === null) {
      return null;
    }
    // Resolving the parent distinguishes a missing final entry from a dangling parent symlink.
    realpathSync(parent);
    return null;
  }
}

/** The real path at `path`, or null only for a confirmed absence. */
function realpathIfExists(path: string): string | null {
  return lstatIfExists(path) === null ? null : realpathSync(path);
}

/** Whether FOLDER holds a regular coordination-kit.json. Lookup failures throw. */
export function isRoot(folder: string): boolean {
  const config = realpathIfExists(join(folder, "coordination-kit.json"));
  return config !== null && statSync(config).isFile();
}

/**
 * The primary checkout of the linked Git worktree at FOLDER, or null when it is none. The Git directory of
 * a linked one names the common one in `commondir`.
 */
function primaryCheckout(folder: string): string | null {
  try {
    const [, named] = /^gitdir: (.+)$/mu.exec(readFileSync(join(folder, ".git"), "utf8")) ?? [];
    if (named === undefined) {
      return null;
    }
    const directory = resolve(folder, named);
    const common = resolve(directory, readFileSync(join(directory, "commondir"), "utf8").trim());
    return basename(common) === ".git" ? dirname(common) : null;
  } catch {
    // A folder, as in a primary checkout, or nothing.
    return null;
  }
}

/** The real top of the Git checkout that holds PATH, or null without one or when it cannot be looked at. */
function checkoutOf(path: string): string | null {
  try {
    for (let at = realpathSync(path); ; at = dirname(at)) {
      if (existsSync(join(at, ".git"))) {
        return at;
      }
      if (at === dirname(at)) {
        return null;
      }
    }
  } catch {
    return null;
  }
}

/** Whether the user owns PATH, or nothing is there. */
const isOwn = (path: string): boolean =>
  [undefined, process.getuid?.()].includes(lstatSync(path, { throwIfNoEntry: false })?.uid);

/** Whether the workspace at ROOT, one of the user, has a project in CHECKOUT, a real path. */
function hasCheckout(root: string, checkout: string): boolean {
  const file = join(root, "coordination-kit.json");
  if (![root, file, join(root, "node_modules")].every(isOwn)) {
    return false;
  }
  const { projects } = JSON.parse(readFileSync(file, "utf8")) as {
    projects: Record<string, { path: string }>;
  };
  return Object.values(projects).some(({ path }) => checkoutOf(resolve(root, path)) === checkout);
}

/**
 * The root of the one workspace that the kit recorded for the user and that has a project in CHECKOUT, a
 * real path, or null. One that is gone or cannot be read counts as without it. Several throw.
 */
function recordedRoot(checkout: string): string | null {
  const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  const records = join(state, "coordination-kit", "workspaces");
  if (!existsSync(records) || !isOwn(records)) {
    return null;
  }
  const roots = new Set<string>();
  for (const name of readdirSync(records)) {
    try {
      const record = join(records, name);
      const root = isOwn(record) ? readFileSync(record, "utf8").trimEnd() : "";
      if (isAbsolute(root) && hasCheckout(root, checkout)) {
        roots.add(realpathSync(root));
      }
    } catch {
      // The others can have it.
    }
  }
  if (roots.size > 1) {
    throw new Error(`several workspaces have the checkout ${checkout}: ${[...roots].join(", ")}`);
  }
  return [...roots][0] ?? null;
}

/**
 * The real path of the root that FOLDER belongs to, or null: the nearest folder at or above it that holds
 * a coordination-kit.json, or the recorded workspace that has the Git checkout there. A linked Git
 * worktree belongs to the root of its primary checkout, whose configuration it has a copy of. Lookup
 * failures of FOLDER throw.
 */
export function workspaceRoot(folder: string): string | null {
  for (let at = resolve(folder); ; at = dirname(at)) {
    at = primaryCheckout(at) ?? at;
    if (isRoot(at)) {
      return realpathSync(at);
    }
    const root = existsSync(join(at, ".git")) ? recordedRoot(realpathSync(at)) : null;
    if (root !== null) {
      return root;
    }
    if (at === dirname(at)) {
      return null;
    }
  }
}

/**
 * Whether the registry of ROOT, a real path, has one of SESSIONS. Nothing of a root runs without
 * one: a checkout from elsewhere cannot know a session's random ID. A registry behind a symbolic
 * link counts as none, because the link could lead to any file that has the ID.
 */
export function hasSession(root: string, sessions: readonly string[]): boolean {
  const file = join(root, ".coordination-kit", "registry.json");
  try {
    if (realpathSync(file) !== file) {
      return false;
    }
    const registry = readFileSync(file, "utf8");
    return sessions.some((session) => registry.includes(`"${session}"`));
  } catch {
    return false;
  }
}

/** What changes when the registry of ROOT is written. */
export function registrySignature(root: string): string {
  const { ctimeMs, ino, size } = statSync(join(root, ".coordination-kit", "registry.json"));
  return `${ino} ${size} ${ctimeMs}`;
}

/** The user's configuration file: in $XDG_CONFIG_HOME, else in ~/.config of the home folder HOME. */
export function userConfigFile(home: string): string {
  const configured = process.env.XDG_CONFIG_HOME;
  // The XDG specification ignores a relative path.
  const directory = configured && isAbsolute(configured) ? configured : join(home, ".config");
  return join(directory, "coordination-kit", "config.json");
}

/** The text of the file at PATH, or null when it is absent. Throws unless only the user writes it. */
export function ownText(path: string): string | null {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT") {
      return null;
    }
    throw new Error(code === "ELOOP" ? "not a regular file" : `cannot read (${code})`, {
      cause: error,
    });
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error("not a regular file");
    }
    if (stat.uid !== process.getuid?.()) {
      throw new Error("not owned by the user");
    }
    if ((stat.mode & 0o022) !== 0) {
      throw new Error("writable by group or others");
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** The `searchPath` of the user's configuration, or no folders when it cannot be used. */
function configuredFolders(home: string): string[] {
  try {
    const { searchPath } = JSON.parse(ownText(userConfigFile(home)) ?? "{}") as {
      searchPath?: unknown;
    };
    const usable =
      Array.isArray(searchPath) &&
      searchPath.every(
        (folder) => typeof folder === "string" && isAbsolute(folder) && !folder.includes(":"),
      );
    return usable ? (searchPath as string[]) : [];
  } catch {
    return [];
  }
}

/**
 * The folders that the user configured, those of PATH, and the usual ones of installed commands: that of
 * the user with the home folder HOME, that of the running Node, whose npm installs there, and Homebrew's.
 */
export function commandFolders(path: string, home: string): string[] {
  return [
    ...configuredFolders(home),
    ...path.split(":").filter(Boolean),
    join(home, ".local", "bin"),
    dirname(process.execPath),
    ...(process.platform === "darwin" ? ["/opt/homebrew/bin"] : []),
    "/usr/local/bin",
  ];
}

/** Whether the workspace at ROOT uses the `coordination-kit` command instead of a pinned copy. */
export function usesCommand(root: string): boolean {
  try {
    const config = JSON.parse(readFileSync(join(root, "coordination-kit.json"), "utf8")) as {
      kit?: unknown;
    };
    return config.kit === "path";
  } catch {
    return false;
  }
}

/**
 * The `coordination-kit` command that npm installed in the first of FOLDERS that has one, or null. It is
 * a link to the CLI file, whose path stays when an upgrade moves the file. Those of a `node_modules`,
 * which npx puts on PATH, belong to one project.
 */
export function kitCommandFile(folders: readonly string[]): string | null {
  const command = folders
    .filter((folder) => isAbsolute(folder) && !/\/node_modules\/\.bin\/?$/u.test(folder))
    .map((folder) => join(folder, "coordination-kit"))
    .find((path) => existsSync(path));
  return command !== undefined && realpathSync(command).endsWith("/dist/cli.js") ? command : null;
}

/**
 * Whether the CLI file, or a link to it, belongs to a release before 0.50.0, the first one that knows the
 * setting `kit`. An older one reports the configuration as invalid.
 */
export function predatesCommand(cli: string): boolean {
  try {
    const metadata = join(dirname(realpathSync(cli)), "..", "package.json");
    const { version } = JSON.parse(readFileSync(metadata, "utf8")) as { version?: unknown };
    return typeof version === "string" && /^0\.[0-4]?\d\./u.test(version);
  } catch {
    return false;
  }
}

/** The CLI that ROOT uses: the user's command, or the one installed in ROOT. The git plugin bundles no CLI. */
export function rootCli(root: string): string {
  if (usesCommand(root)) {
    const command = kitCommandFile(commandFolders(process.env.PATH ?? "", homedir()));
    if (command === null) {
      throw new Error(
        `${root} uses the coordination-kit command, which npm installed nowhere on PATH: ${INSTALL_COMMAND}`,
      );
    }
    if (predatesCommand(command)) {
      throw new Error(
        `${root} uses the coordination-kit command, which is too old for it: ${INSTALL_COMMAND}`,
      );
    }
    return command;
  }
  const own = join(root, "node_modules", "@andornaut", "coordination-kit", "dist", "cli.js");
  if (!existsSync(own)) {
    throw new Error(
      `Coordination Kit is not installed in ${root}: run npm ci --ignore-scripts there to install its pinned kit`,
    );
  }
  return own;
}
