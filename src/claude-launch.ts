// What a Claude session launched outside its checkout needs: the settings that `/cd` does not load,
// and the checks of the checkout and the workspace root before the launch.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

import { errorMessage, isObject } from "./coordination-cli.ts";
import { frontendFile, writePrivate } from "./private-file.ts";
import { type Problem, problem } from "./problems.ts";
import { checkoutPathReason } from "./session-plan.ts";
import { quote } from "./shell-quote.ts";
import type { Env, Layout, Session, SessionEntry, SessionSettings } from "./types.ts";

/** The settings Workspace Kit reads from one file. Its other content never leaves the reader. */
interface CheckoutSettings {
  file: string;
  autoMemoryDirectory: unknown;
  disableAllHooks: boolean | undefined;
  sessionStart: unknown;
}

/** Errors name the file and the fault only: JSON.parse messages quote the content. */
function readSettings(file: string): CheckoutSettings {
  const absent = {
    file,
    autoMemoryDirectory: undefined,
    disableAllHooks: undefined,
    sessionStart: undefined,
  };
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT") {
      return absent;
    }
    // eslint-disable-next-line preserve-caught-error
    throw new Error(`${file}: unreadable Claude settings (${code ?? "unknown error"})`);
  }
  let settings: unknown;
  try {
    settings = JSON.parse(text);
  } catch {
    settings = undefined;
  }
  if (!isObject(settings)) {
    throw new Error(`${file}: Claude settings are not a JSON object`);
  }
  const { autoMemoryDirectory, disableAllHooks, hooks } = settings;
  if (hooks !== undefined && !isObject(hooks)) {
    throw new Error(`${file}: invalid hooks`);
  }
  return {
    file,
    autoMemoryDirectory,
    disableAllHooks: typeof disableAllHooks === "boolean" ? disableAllHooks : undefined,
    sessionStart: hooks?.SessionStart,
  };
}

/** The start sources before `/cd`. Claude runs the checkout's own hooks for the later ones. */
const LAUNCH_SOURCES = ["startup", "resume"];

/** The launch sources that a SessionStart matcher selects, by Claude's matcher rules. */
function launchSources(matcher: string): string[] {
  if (matcher === "" || matcher === "*") {
    return LAUNCH_SOURCES;
  }
  if (/^[\w\-\s,|]+$/.test(matcher)) {
    const names = matcher.split(/[,|]/).map((name) => name.trim());
    return LAUNCH_SOURCES.filter((source) => names.includes(source));
  }
  const pattern = new RegExp(matcher);
  return LAUNCH_SOURCES.filter((source) => pattern.test(source));
}

/** A command hook that runs in CWD, with CWD as its project directory. */
function hookInCheckout(cwd: string, hook: Record<string, unknown>): Record<string, unknown> {
  // Claude replaces this placeholder with the launch directory.
  // eslint-disable-next-line no-template-curly-in-string
  const inCheckout = (text: string) => text.replaceAll("${CLAUDE_PROJECT_DIR}", () => cwd);
  const { args, command, shell } = hook;
  if (typeof command !== "string") {
    throw new Error("command");
  }
  if (args !== undefined) {
    if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string")) {
      throw new Error("args");
    }
    return {
      ...hook,
      command: "env",
      args: ["-C", cwd, `CLAUDE_PROJECT_DIR=${cwd}`, ...[command, ...args].map(inCheckout)],
    };
  }
  if (shell !== undefined && shell !== "bash") {
    throw new Error("shell");
  }
  return {
    ...hook,
    command:
      `cd ${quote(cwd)} || exit 1\n` +
      `export CLAUDE_PROJECT_DIR=${quote(cwd)}\n${inCheckout(command)}`,
  };
}

/**
 * The SessionStart groups of one settings file for the launch sources. Claude skips every hook type
 * but `command` at launch, so only those are passed.
 */
function launchHooks(cwd: string, { file, sessionStart }: CheckoutSettings): unknown[] {
  if (sessionStart === undefined) {
    return [];
  }
  try {
    if (!Array.isArray(sessionStart)) {
      throw new Error("SessionStart");
    }
    return (sessionStart as unknown[]).flatMap((group) => {
      if (
        !isObject(group) ||
        !Array.isArray(group.hooks) ||
        !(group.hooks as unknown[]).every(isObject) ||
        !(group.matcher === undefined || typeof group.matcher === "string")
      ) {
        throw new Error("group");
      }
      const sources = launchSources(group.matcher ?? "");
      const hooks = (group.hooks as Record<string, unknown>[])
        .filter((hook) => hook.type === "command")
        .map((hook) => hookInCheckout(cwd, hook));
      return sources.length && hooks.length ? [{ matcher: sources.join("|"), hooks }] : [];
    });
  } catch {
    throw new Error(`${file}: a SessionStart hook is invalid or unsupported`);
  }
}

/** The root of the Git repository that contains DIRECTORY, else DIRECTORY. */
function repositoryRoot(directory: string): string {
  for (let path = directory; ; path = dirname(path)) {
    if (existsSync(resolve(path, ".git"))) {
      return path;
    }
    if (path === dirname(path)) {
      return directory;
    }
  }
}

/** The auto memory directory that one settings file chooses, by Claude's rule for the value. */
function chosenMemory({ autoMemoryDirectory, file }: CheckoutSettings): string {
  if (typeof autoMemoryDirectory !== "string" || !/^(?:~\/|\/)/.test(autoMemoryDirectory)) {
    throw new Error(`${file}: autoMemoryDirectory must be absolute or start with ~/`);
  }
  return autoMemoryDirectory;
}

const configDirectory = (env: Env): string =>
  resolve(env.CLAUDE_CONFIG_DIR || resolve(env.HOME || homedir(), ".claude"));

const userSettings = (env: Env): string => resolve(configDirectory(env), "settings.json");
const projectSettings = (directory: string): string[] => [
  resolve(directory, ".claude/settings.local.json"),
  resolve(directory, ".claude/settings.json"),
];

interface LaunchSettings extends Record<string, unknown> {
  hooks?: { SessionStart: unknown[] };
}

/**
 * The settings that `/cd CWD` does not load: the checkout's auto memory directory and its
 * SessionStart hooks for the launch. The directory is the one the checkout's settings choose, else
 * the repository's default. It is omitted when every launch directory has the same one.
 */
export function checkoutSettings(cwd: string, env: Env): LaunchSettings {
  const user = readSettings(userSettings(env));
  const [local, project] = projectSettings(cwd).map(readSettings) as [
    CheckoutSettings,
    CheckoutSettings,
  ];
  const memorySource = [local, project].find((file) => file.autoMemoryDirectory !== undefined);
  // The user's choice and a named project directory apply to every launch directory.
  const sharedMemory =
    user.autoMemoryDirectory !== undefined ||
    Boolean(env.CLAUDE_CONFIG_DIR && env.CLAUDE_CODE_PROJECT_DIR_NAME);
  const hooks =
    (local.disableAllHooks ?? project.disableAllHooks) === true
      ? []
      : [project, local].flatMap((settings) => launchHooks(cwd, settings));
  return {
    ...(memorySource
      ? { autoMemoryDirectory: chosenMemory(memorySource) }
      : sharedMemory
        ? {}
        : {
            autoMemoryDirectory: resolve(
              configDirectory(env),
              "projects",
              repositoryRoot(cwd).replaceAll(/[^a-zA-Z0-9]/g, "-"),
              "memory",
            ),
          }),
    ...(hooks.length ? { hooks: { SessionStart: hooks } } : {}),
  };
}

/** Why a Claude session cannot launch outside CWD and move there, or null. */
export function checkoutProblem(subject: string, cwd: string, env: Env): Problem | null {
  const reason = checkoutPathReason(cwd);
  if (reason) {
    return problem("checkout-path-unsupported", `${subject}: ${reason}`, subject);
  }
  try {
    checkoutSettings(cwd, env);
    return null;
  } catch (error) {
    return problem("checkout-settings-invalid", `${subject}: ${errorMessage(error)}`, subject);
  }
}

/**
 * Write the settings file of a Claude session: what a launch outside its checkout needs, and a hook that
 * shows the startup INSTRUCTIONS again after `/clear`. It is private, because hook commands are the
 * user's. Each launch replaces it.
 */
export function writeLaunchSettings<
  S extends Pick<Session, "conversation" | "cwd" | "harness" | "launchCwd">,
>(
  { stateDir }: Pick<Layout, "stateDir">,
  session: S,
  instructions: string,
  env: Env,
): S & Pick<Session, "settingsFile"> {
  if (session.harness !== "claude") {
    return session;
  }
  const path = frontendFile(stateDir, session.conversation, "settings.json");
  const settings = session.launchCwd ? checkoutSettings(session.cwd, env) : {};
  const show = {
    matcher: "clear",
    hooks: [{ type: "command", command: `cat ${quote(instructions)}` }],
  };
  settings.hooks = { SessionStart: [...(settings.hooks?.SessionStart ?? []), show] };
  writePrivate(path, `${JSON.stringify(settings, null, 2)}\n`);
  return { ...session, settingsFile: path };
}

/** Whether a Git remote URL has a path segment named `.git`, which Claude Remote Control refuses. */
export function hasGitSegment(url: string): boolean {
  return url.split(/[/:]/).includes(".git");
}

/**
 * The problem of a workspace root whose origin Claude Remote Control refuses, when Remote Control is
 * on and one of the Claude launch DIRECTORIES is the root. The URL can hold a credential, so the
 * message omits it.
 */
export function remoteOriginProblems(
  settings: SessionSettings,
  root: string,
  directories: string[],
): Problem[] {
  if (!settings.claude.remoteControl || !directories.includes(root)) {
    return [];
  }
  let url: string;
  try {
    url = execFileSync("git", ["-C", root, "remote", "get-url", "origin"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    // Without a repository, an origin or Git there is no URL to refuse.
    return [];
  }
  return hasGitSegment(url)
    ? [
        problem(
          "remote-control-origin-rejected",
          `${root}: Claude Remote Control rejects the origin URL, which has a path segment named .git`,
        ),
      ]
    : [];
}

/** The problems `check` reports for the Claude sessions among ENTRIES. */
export function claudeLaunchProblems(
  settings: SessionSettings,
  root: string,
  entries: SessionEntry[],
  env: Env,
): Problem[] {
  const claude = entries.filter((entry) => entry.harness === "claude");
  return [
    ...claude
      // The sessions of a crew share its checkout.
      .filter((entry, index) => claude.findIndex(({ crew }) => crew === entry.crew) === index)
      .filter((entry) => entry.claudeLaunchCwd !== entry.cwd)
      .map((entry) => checkoutProblem(entry.crew, entry.cwd, env))
      .filter((found) => found !== null),
    ...remoteOriginProblems(
      settings,
      root,
      claude.map((entry) => entry.claudeLaunchCwd),
    ),
  ];
}
