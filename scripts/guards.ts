// Source-list and release guards shared by check-source.ts and pack.ts. They run on the host as
// the invoking user and use only node: builtins plus git.
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

/** The uid and gid every container runs as; nothing on the host is owned by them. */
export const CONTAINER_ID = 19001;
export const DEFAULT_VOLUME = "coordination-kit-npm-check";

export class GuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GuardError";
  }
}

/** The verification image is the Node version pinned in .nvmrc. */
export function checkImage(root: string): string {
  return `node:${readFileSync(join(root, ".nvmrc"), "utf8").trim().replace(/^v/, "")}`;
}

function git(root: string, args: string[]): Buffer {
  const result = spawnSync("git", ["-C", root, ...args], { maxBuffer: 1 << 30 });
  if (result.status !== 0) {
    throw new GuardError(`git ${args[0] ?? ""} failed: ${result.stderr.toString("utf8").trim()}`);
  }
  return result.stdout;
}

function nulSplit(data: Buffer): string[] {
  return data
    .toString("utf8")
    .split("\0")
    .filter((entry) => entry !== "");
}

function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function walk(
  root: string,
  skip: (relativePath: string) => boolean,
  visit: (path: string) => void,
): void {
  const recurse = (path: string): void => {
    visit(path);
    const stats = lstatSync(path);
    if (stats.isDirectory() && !stats.isSymbolicLink()) {
      for (const name of readdirSync(path).sort()) {
        const child = join(path, name);
        if (!skip(relative(root, child))) {
          recurse(child);
        }
      }
    }
  };
  recurse(root);
}

/**
 * The files a check sees: Git's tracked and untracked list, or a snapshot's files outside
 * .claude, node_modules and dist. Paths a worktree deletes are left out, so a copy of the list
 * matches the fingerprinted tree.
 */
export function sourceList(root: string): string[] {
  let names: string[];
  if (existsSync(join(root, ".git"))) {
    names = nulSplit(
      git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "--deduplicate", "-z"]),
    );
  } else {
    names = [];
    const pruned = new Set([".claude", "node_modules", "dist"]);
    walk(
      root,
      (path) => pruned.has(path),
      (path) => {
        const stats = lstatSync(path);
        if (path !== root && (stats.isFile() || stats.isSymbolicLink())) {
          names.push(relative(root, path));
        }
      },
    );
  }
  return names.filter((name) => present(resolve(root, name)));
}

const CREDENTIAL_SHAPED = /\/(\.env|\.env\..*|\.ssh|\.private)\//;

export function requireSourcePaths(names: readonly string[]): void {
  if (names.some((name) => CREDENTIAL_SHAPED.test(`/${name}/`))) {
    throw new GuardError("refusing a credential-shaped path in the source snapshot");
  }
}

/** `--group-add` arguments for the distinct groups of `paths`, so uid 19001 can read them. */
export function groupAdds(paths: readonly string[]): string[] {
  const gids = [...new Set(paths.map((path) => lstatSync(path).gid))].sort((a, b) => a - b);
  return gids.flatMap((gid) => ["--group-add", String(gid)]);
}

/** Run a command with inherited output; returns its exit status (1 when it could not start). */
export function run(
  command: string,
  args: readonly string[],
  options: SpawnSyncOptions = {},
): number {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.error !== undefined) {
    process.stderr.write(`coordination-kit: ${command}: ${result.error.message}\n`);
    return 1;
  }
  return result.status ?? 1;
}

/** Whether pack's two arguments are an exact 40-hex SHA and a new absolute directory. */
export function validPackArgs(args: readonly string[]): boolean {
  const [sha, output] = args;
  return (
    args.length === 2 &&
    sha !== undefined &&
    /^[0-9a-f]{40}$/.test(sha) &&
    output !== undefined &&
    isAbsolute(output) &&
    !existsSync(output)
  );
}
