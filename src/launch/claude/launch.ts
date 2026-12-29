// What a Claude session launched outside its working directory needs: the settings that `/cd` does
// not load, and the checks of that directory and the workspace root before the launch.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

import { claudeSettingsFile } from "../../adapters/claude/archive.ts";
import { shellWord } from "../../core/cli/command.ts";
import { errorMessage } from "../../core/errors.ts";
import { isRecord } from "../../core/validate.ts";
import type { SessionEntry } from "../coordination.ts";
import { type Problem, problem } from "../problems.ts";
import { movePathReason } from "../sessions/plan.ts";
import { writePrivate } from "../sessions/privateFile.ts";
import type { Env, Layout, Session, SessionSettings } from "../types.ts";

/** The settings that are read from one file. Its other content never leaves the reader. */
interface SettingsFile {
  file: string;
  autoMemoryDirectory: unknown;
  disableAllHooks: boolean | undefined;
  sessionStart: unknown;
}

/** Errors name the file and the fault only: JSON.parse messages shellWord the content. */
function readSettings(file: string): SettingsFile {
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
  if (!isRecord(settings)) {
    throw new Error(`${file}: Claude settings are not a JSON object`);
  }
  const { autoMemoryDirectory, disableAllHooks, hooks } = settings;
  if (hooks !== undefined && !isRecord(hooks)) {
    throw new Error(`${file}: invalid hooks`);
  }
  return {
    file,
    autoMemoryDirectory,
    disableAllHooks: typeof disableAllHooks === "boolean" ? disableAllHooks : undefined,
    sessionStart: hooks?.SessionStart,
  };
}

/**
 * The start sources before `/cd`. Claude runs the working directory's own hooks for the later ones.
 */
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
function hookIn(cwd: string, hook: Record<string, unknown>): Record<string, unknown> {
  // Claude replaces this placeholder with the launch directory.
  // eslint-disable-next-line no-template-curly-in-string
  const withDirectory = (text: string) => text.replaceAll("${CLAUDE_PROJECT_DIR}", () => cwd);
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
      command: "sh",
      args: [
        "-c",
        'cd "$1" || exit 1; export CLAUDE_PROJECT_DIR="$1"; shift; exec "$@"',
        ...["sh", cwd, ...[command, ...args].map(withDirectory)],
      ],
    };
  }
  if (shell !== undefined && shell !== "bash") {
    throw new Error("shell");
  }
  return {
    ...hook,
    command:
      `cd ${shellWord(cwd)} || exit 1\n` +
      `export CLAUDE_PROJECT_DIR=${shellWord(cwd)}\n${withDirectory(command)}`,
  };
}

/**
 * The SessionStart groups of one settings file for the launch sources. Claude skips every hook type
 * but `command` at launch, so only those are passed.
 */
function launchHooks(cwd: string, { file, sessionStart }: SettingsFile): unknown[] {
  if (sessionStart === undefined) {
    return [];
  }
  try {
    if (!Array.isArray(sessionStart)) {
      throw new Error("SessionStart");
    }
    return (sessionStart as unknown[]).flatMap((group) => {
      if (
        !isRecord(group) ||
        !Array.isArray(group.hooks) ||
        !(group.hooks as unknown[]).every(isRecord) ||
        !(group.matcher === undefined || typeof group.matcher === "string")
      ) {
        throw new Error("group");
      }
      const sources = launchSources(group.matcher ?? "");
      const hooks = (group.hooks as Record<string, unknown>[])
        .filter((hook) => hook.type === "command")
        .map((hook) => hookIn(cwd, hook));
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
function chosenMemory({ autoMemoryDirectory, file }: SettingsFile): string {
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
 * The settings that `/cd CWD` does not load: the working directory's auto memory directory and its
 * SessionStart hooks for the launch. The directory is the one its settings choose, else
 * the repository's default. It is omitted when every launch directory has the same one.
 */
export function launchSettings(cwd: string, env: Env): LaunchSettings {
  const user = readSettings(userSettings(env));
  const [local, project] = projectSettings(cwd).map(readSettings) as [SettingsFile, SettingsFile];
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
export function moveProblem(subject: string, cwd: string, env: Env): Problem | null {
  const reason = movePathReason(cwd);
  if (reason) {
    return problem("working-directory-unsupported", reason, subject);
  }
  try {
    launchSettings(cwd, env);
    return null;
  } catch (error) {
    return problem("claude-settings-invalid", errorMessage(error), subject);
  }
}

/**
 * What the hook for `/clear` and `/resume` of the Claude session launched with CONVERSATION runs of the kit.
 * Claude writes the source and the conversation's ID to its stdin, and the parent of its shell is the Claude
 * process.
 */
export const clearedCommand = (conversation: string): string =>
  `wake next --harness claude --conversation ${conversation} --client "$PPID"`;

/**
 * Write the settings file of a Claude session: what a launch outside its working directory needs,
 * a hook that shows the startup INSTRUCTIONS again after `/clear` and runs CLEARED, the command that
 * moves the session to the new conversation, one that runs CLEARED after `/resume`, which moves it back
 * to an earlier one, and without Remote Control the value that keeps the user's `remoteControlAtStartup`
 * from turning it on. It is private, because hook commands are the user's. Each launch replaces it.
 */
export function writeLaunchSettings<
  S extends Pick<Session, "conversation" | "cwd" | "harness" | "launchCwd" | "remoteControl">,
>(
  { stateDir }: Pick<Layout, "stateDir">,
  session: S,
  instructions: string,
  cleared: string,
  env: Env,
): S & Pick<Session, "settingsFile"> {
  if (session.harness !== "claude") {
    return session;
  }
  const path = claudeSettingsFile(stateDir, session.conversation);
  const settings = session.launchCwd ? launchSettings(session.cwd, env) : {};
  // In the background and without output, so that it neither delays nor fails the hook. A shell gives
  // a background command no stdin of its own accord.
  const move = `{ ${cleared} <&3 >/dev/null 2>&1 & } 3<&0`;
  const show = {
    matcher: "clear",
    hooks: [{ type: "command", command: `${move}; cat ${shellWord(instructions)}` }],
  };
  if (session.remoteControl !== true) {
    settings.remoteControlAtStartup = false;
  }
  const reopen = { matcher: "resume", hooks: [{ type: "command", command: move }] };
  settings.hooks = { SessionStart: [...(settings.hooks?.SessionStart ?? []), show, reopen] };
  writePrivate(path, `${JSON.stringify(settings, null, 2)}\n`);
  return { ...session, settingsFile: path };
}

/**
 * Whether a Git remote URL has a path segment named `.git`, which Claude Remote Control refuses.
 */
export function hasGitSegment(url: string): boolean {
  return url.split(/[/:]/).includes(".git");
}

/**
 * The problem of a workspace root whose origin Claude Remote Control refuses, when Remote Control
 * is on. The URL can hold a credential, so the message omits it.
 */
export function remoteOriginProblems(settings: SessionSettings, root: string): Problem[] {
  if (!settings.claude.remoteControl) {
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
          "Claude Remote Control rejects the origin URL, which has a path segment named .git",
          root,
        ),
      ]
    : [];
}

/** The problems `check` reports for the Claude sessions among ENTRIES. */
export function claudeLaunchProblems(
  settings: SessionSettings,
  root: string,
  entries: Pick<SessionEntry, "address" | "cwd" | "harness">[],
  env: Env,
): Problem[] {
  const claude = entries.filter((entry) => entry.harness === "claude");
  const seenAddresses = new Set<string>();
  return [
    ...claude
      // The sessions of a role share its working directory.
      .filter((entry) => {
        if (seenAddresses.has(entry.address)) {
          return false;
        }
        seenAddresses.add(entry.address);
        return true;
      })
      .filter((entry) => entry.cwd !== root)
      .map((entry) => moveProblem(entry.address, entry.cwd, env))
      .filter((found) => found !== null),
    ...(claude.length ? remoteOriginProblems(settings, root) : []),
  ];
}
