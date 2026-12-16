import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { readJson } from "../files/durable.ts";
import type { GitRunner } from "../git.ts";
import { STANDALONE_CONFIG_FILE, STANDALONE_STATE_DIR } from "./standalone.ts";
import { contains, hasGitAncestor } from "./stateRoot.ts";

export const EXTERNAL_BINDING_FILE = "checkout.json";

function cloneBinding(git: GitRunner, sourceRoot: string) {
  const gitDir = realpathSync(
    git(sourceRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trimEnd(),
  );
  const primary = git(sourceRoot, ["worktree", "list", "--porcelain", "-z"]).split("\0")[0];
  if (!primary?.startsWith("worktree ")) {
    throw new Error("external coordination requires a Git checkout");
  }
  const root = realpathSync(primary.slice("worktree ".length));
  return { gitDir, root, schema: 1 };
}

function canonicalDirectory(path: string): string {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) {
    return join(canonicalDirectory(dirname(path)), path.slice(dirname(path).length));
  }
  const canonical = realpathSync(path);
  if (!lstatSync(canonical).isDirectory()) {
    throw new Error(`${path}: expected a directory`);
  }
  return canonical;
}

export function externalFileExists(path: string): boolean {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry && (!entry.isFile() || entry.nlink !== 1)) {
    throw new Error(`${path}: expected a regular file with one link`);
  }
  return entry !== undefined;
}

export function externalPaths(git: GitRunner, sourceRoot: string, requested: string) {
  if (
    !isAbsolute(requested) ||
    /[\0\r\n]/.test(requested) ||
    requested.split("/").some((part) => part === "..")
  ) {
    throw new Error("external root must be an absolute directory path without parent segments");
  }
  const binding = cloneBinding(git, sourceRoot);
  const externalRoot = canonicalDirectory(resolve(requested));
  if (
    [binding.root, binding.gitDir].some(
      (source) => contains(source, externalRoot) || contains(externalRoot, source),
    ) ||
    hasGitAncestor(externalRoot)
  ) {
    throw new Error("external root must be outside Git checkouts and Git directories");
  }
  const varDir = join(externalRoot, STANDALONE_STATE_DIR);
  const runtime = lstatSync(varDir, { throwIfNoEntry: false });
  if (runtime && !runtime.isDirectory()) {
    throw new Error(`${varDir}: expected a directory`);
  }
  const configFile = join(externalRoot, STANDALONE_CONFIG_FILE);
  const bindingFile = join(externalRoot, EXTERNAL_BINDING_FILE);
  const hasBinding = externalFileExists(bindingFile);
  const hasConfig = externalFileExists(configFile);
  if (
    (hasBinding && !isDeepStrictEqual(readJson(bindingFile), binding)) ||
    (!hasBinding && (hasConfig || runtime))
  ) {
    throw new Error("external state is not bound to this Git checkout");
  }
  return { binding, bindingFile, configFile, externalRoot, hasBinding, varDir };
}

export function defaultExternalRoot(
  git: GitRunner,
  sourceRoot: string,
  env: NodeJS.ProcessEnv,
): string {
  const { gitDir } = cloneBinding(git, sourceRoot);
  const key = createHash("sha256").update(gitDir).digest("hex");
  const state =
    env.XDG_DATA_HOME && isAbsolute(env.XDG_DATA_HOME)
      ? env.XDG_DATA_HOME
      : join(env.HOME || homedir(), ".local", "share");
  return join(state, "coordination-kit", "projects", key);
}

export function discoverExternalRoot(
  git: GitRunner,
  sourceRoot: string,
  env: NodeJS.ProcessEnv,
  explicit?: string,
): string | undefined {
  if (explicit !== undefined) {
    return externalPaths(git, sourceRoot, explicit).externalRoot;
  }
  if (lstatSync(join(sourceRoot, STANDALONE_CONFIG_FILE), { throwIfNoEntry: false })) {
    return undefined;
  }
  let primary: string;
  try {
    primary = cloneBinding(git, sourceRoot).root;
  } catch (error) {
    if (env.COORDINATION_KIT_EXTERNAL_ROOT) {
      throw error;
    }
    return undefined;
  }
  if (lstatSync(join(primary, STANDALONE_CONFIG_FILE), { throwIfNoEntry: false })) {
    return undefined;
  }
  const defaultRoot = defaultExternalRoot(git, sourceRoot, env);
  if (lstatSync(defaultRoot, { throwIfNoEntry: false })) {
    return externalPaths(git, sourceRoot, defaultRoot).externalRoot;
  }
  const configured = env.COORDINATION_KIT_EXTERNAL_ROOT;
  return configured ? externalPaths(git, sourceRoot, configured).externalRoot : undefined;
}
