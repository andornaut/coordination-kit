// What a Claude session launched outside its checkout needs: the settings that `/cd` does not load,
// and the checks of the checkout and the workspace root before the launch.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

import { errorMessage, isObject } from "./coordination-cli.ts";
import { type Problem, problem } from "./problems.ts";
import { checkoutPathReason, quote } from "./session-plan.ts";
import type { Env, Layout, RoleEntry, Session, SessionSettings } from "./types.ts";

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

/**
 * Whether any settings file that applies during a launch from ROOT to CWD disables hooks. It ignores
 * which file takes precedence, because a handoff prompt that a hook does not deliver is lost.
 */
export function hooksDisabled(root: string, cwd: string, env: Env): boolean {
  return [userSettings(env), ...projectSettings(root), ...projectSettings(cwd)]
    .map(readSettings)
    .some((settings) => settings.disableAllHooks === true);
}

/** Longer than start's waits for the launch prompt, 60 seconds, and the move, MOVE_TIMEOUT_MS. */
const PROMPT_WAIT_SECONDS = 300;

/**
 * The SessionStart group that gives a session PROMPT-FILE's text once its process is in CWD. Claude
 * runs an asyncRewake hook in the background and starts a turn with its stderr when it exits 2. The
 * hook removes the file first, so the prompt is delivered at most once, and exits 0 when the file is
 * gone, the session ended or the wait expired.
 */
export function promptHook(
  cwd: string,
  promptFile: string,
  waitSeconds = PROMPT_WAIT_SECONDS,
): { matcher: string; hooks: Record<string, unknown>[] } {
  const command = `claude=$PPID
file=${quote(promptFile)}
waited=0
while [ "$waited" -lt ${waitSeconds} ]; do
  cwd=$(readlink "/proc/$claude/cwd" 2>/dev/null) || exit 0
  if [ "$cwd" = ${quote(cwd)} ]; then
    { prompt=$(cat "$file") && rm "$file"; } 2>/dev/null || exit 0
    printf '%s\\n' "$prompt" >&2
    exit 2
  fi
  waited=$((waited + 1))
  sleep 1
done
exit 0`;
  return {
    matcher: LAUNCH_SOURCES.join("|"),
    hooks: [{ type: "command", command, asyncRewake: true, timeout: waitSeconds + 60 }],
  };
}

/**
 * The settings that `/cd CWD` does not load: the checkout's auto memory directory and its
 * SessionStart hooks for the launch. The directory is the one the checkout's settings choose, else
 * the repository's default. It is omitted when every launch directory has the same one.
 */
export function checkoutSettings(cwd: string, env: Env): Record<string, unknown> {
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

/**
 * Why a Claude session cannot launch outside CWD and move there, or null. A held handoff target
 * gives HELD-ROOT, whose settings can also disable the hook that delivers its prompt.
 */
export function checkoutProblem(
  role: string,
  cwd: string,
  env: Env,
  heldRoot?: string,
): Problem | null {
  const reason = checkoutPathReason(cwd);
  if (reason) {
    return problem("checkout-path-unsupported", `${role}: ${reason}`, role);
  }
  try {
    checkoutSettings(cwd, env);
    if (heldRoot !== undefined) {
      hooksDisabled(heldRoot, cwd, env);
    }
    return null;
  } catch (error) {
    return problem("checkout-settings-invalid", `${role}: ${errorMessage(error)}`, role);
  }
}

/** Replace an owned private file, or create it. */
function writePrivate(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.uid !== process.getuid?.())) {
    throw new Error("Claude launch file is not an owned file");
  }
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, text, { flag: "wx", mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * Write the settings file of a Claude session that launches outside its checkout, and with a PROMPT
 * the file that its hook delivers. Both are private: hook commands are the user's. Each launch
 * replaces or removes both files, so no launch reuses an earlier one's prompt.
 */
export function writeLaunchSettings<
  S extends Pick<Session, "cwd" | "harness" | "id" | "launchCwd">,
>(
  { stateDir }: Pick<Layout, "stateDir">,
  session: S,
  env: Env,
  prompt?: string,
): S & Pick<Session, "settingsFile"> {
  if (session.harness !== "claude") {
    return session;
  }
  const path = resolve(stateDir, "session-frontends", `${session.id}.settings.json`);
  const promptFile = resolve(stateDir, "session-frontends", `${session.id}.prompt.txt`);
  rmSync(promptFile, { force: true });
  const settings = session.launchCwd ? checkoutSettings(session.cwd, env) : {};
  if (session.launchCwd && prompt !== undefined) {
    const { SessionStart = [] } = (settings.hooks ?? {}) as { SessionStart?: unknown[] };
    settings.hooks = { SessionStart: [...SessionStart, promptHook(session.cwd, promptFile)] };
    writePrivate(promptFile, prompt);
  }
  if (!Object.keys(settings).length) {
    rmSync(path, { force: true });
    return session;
  }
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

/** The problems `check` reports for the Claude roles among ENTRIES. */
export function claudeLaunchProblems(
  settings: SessionSettings,
  root: string,
  entries: RoleEntry[],
  env: Env,
): Problem[] {
  const claude = entries.filter((entry) => entry.harness === "claude");
  return [
    ...claude
      .filter((entry) => entry.claudeLaunchCwd !== entry.cwd)
      .map((entry) => checkoutProblem(entry.address, entry.cwd, env))
      .filter((found) => found !== null),
    ...remoteOriginProblems(
      settings,
      root,
      claude.map((entry) => entry.claudeLaunchCwd),
    ),
  ];
}
