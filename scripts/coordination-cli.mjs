import { spawnSync } from "node:child_process";
import { isAbsolute, resolve } from "node:path";
import { installedMessaging } from "./role-tools.mjs";

// Workspace Kit reads Coordination Kit state only through the installed CLI.
// Each normalise function below is the one place that knows a command's JSON shape.
// CLEANUP (added 2026-12-17): confirm against the Coordination Kit 20 candidate archive
// that role list `apps` omits kits and the workspace role, and that `root` is the
// real path given to --root. Then remove this note.

const HARNESSES = ["claude", "codex"];
const object = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value) => typeof value === "string" && value.length > 0;
const absolute = (value) => text(value) && isAbsolute(value);

/** The default CLI port: run the workspace's installed Coordination Kit. */
// `wake pause` waits up to 30 seconds for in-flight wakes before it answers.
export function installedCk(timeout = 60000) {
  return (root, args, env) => {
    const messaging = installedMessaging(root);
    if (messaging.status !== "available") throw new Error(messaging.reason);
    return spawnSync(
      process.execPath,
      [messaging.cli, "--root", root, ...args],
      {
        env,
        encoding: "utf8",
        timeout,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  };
}

// Workspace Kit acts for the workspace, never as the calling conversation.
function operatorEnv(env) {
  const result = { ...env };
  delete result.CLAUDE_CODE_SESSION_ID;
  delete result.CODEX_THREAD_ID;
  return result;
}

export function ckJson(ports, root, args) {
  const command = `coordination-kit ${args.slice(0, 2).join(" ")}`;
  const result = (ports.ck ?? installedCk())(
    root,
    args,
    operatorEnv(ports.env ?? process.env),
  );
  if (result.error || result.status !== 0)
    throw new Error(
      `${command} failed: ${
        result.stderr?.trim() ||
        result.error?.message ||
        `exit ${result.status}`
      }`,
    );
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(`${command} printed invalid JSON`);
  }
}

/**
 * Normalise `role list` output (Coordination Kit 20):
 *
 *   {"revision": N, "root": ABS, "stateDir": ABS, "codexControlSocket": ABS|null,
 *    "apps": [{"app", "path": ABS}],
 *    "roles": [{"address", "app", "role", "default", "harness",
 *      "conversations": {"claude", "codex"}, "worktree": ABS, "cwd": ABS}]}
 *
 * Returns the same fields with `apps` and `roles` keyed by ID and address.
 */
export function normaliseRoleList(raw) {
  const invalid = (detail) =>
    new Error(`Unexpected coordination-kit role list output: ${detail}`);
  if (!object(raw) || !Number.isSafeInteger(raw.revision) || raw.revision < 0)
    throw invalid("revision");
  for (const field of ["root", "stateDir"])
    if (!absolute(raw[field])) throw invalid(field);
  if (raw.codexControlSocket !== null && !absolute(raw.codexControlSocket))
    throw invalid("codexControlSocket");
  if (!Array.isArray(raw.apps)) throw invalid("apps");
  if (!Array.isArray(raw.roles)) throw invalid("roles");
  const apps = {};
  for (const entry of raw.apps) {
    if (!object(entry) || !text(entry.app) || !absolute(entry.path))
      throw invalid("app");
    if (Object.hasOwn(apps, entry.app)) throw invalid(`duplicate ${entry.app}`);
    apps[entry.app] = { path: entry.path };
  }
  const roles = {};
  for (const entry of raw.roles) {
    if (!object(entry) || !text(entry.address)) throw invalid("address");
    const { address, conversations } = entry;
    if (Object.hasOwn(roles, address)) throw invalid(`duplicate ${address}`);
    if (
      !text(entry.app) ||
      !(entry.role === null || text(entry.role)) ||
      typeof entry.default !== "boolean" ||
      !HARNESSES.includes(entry.harness) ||
      !object(conversations) ||
      !HARNESSES.every(
        (harness) =>
          conversations[harness] === null || text(conversations[harness]),
      ) ||
      !absolute(entry.worktree) ||
      !absolute(entry.cwd)
    )
      throw invalid(address);
    roles[address] = {
      address,
      app: entry.app,
      role: entry.role,
      default: entry.default,
      harness: entry.harness,
      conversations: {
        claude: conversations.claude,
        codex: conversations.codex,
      },
      worktree: entry.worktree,
      cwd: entry.cwd,
    };
  }
  return {
    revision: raw.revision,
    root: raw.root,
    stateDir: raw.stateDir,
    codexControlSocket: raw.codexControlSocket,
    apps,
    roles,
  };
}

/** Read the role list for this workspace. Callers fence on its revision by reading it again. */
export function readRoleList(ports, root) {
  const roleList = normaliseRoleList(ckJson(ports, root, ["role", "list"]));
  if (roleList.root !== root)
    throw new Error(
      `coordination-kit role list reported root ${roleList.root} for ${root}`,
    );
  return roleList;
}

/** Paths and apps for the workspace, all taken from the role list. */
export function workspaceLayout(roleList) {
  return {
    root: roleList.root,
    varDir: roleList.stateDir,
    handoffsDir: resolve(roleList.stateDir, "handoffs"),
    config: { apps: roleList.apps },
  };
}

export function requireRole(roleList, role) {
  if (!Object.hasOwn(roleList.roles, role))
    throw new Error(`no registered role named ${role}`);
  return role;
}

/** The apps that selected roles belong to. */
export function appsForRoles(roleList, roles) {
  return [...new Set(roles.map((role) => roleList.roles[role].app))].sort();
}

/** The Codex control socket, or null when Coordination Kit reports none. */
export function controlSocket(roleList) {
  return roleList.codexControlSocket;
}

/**
 * Normalise `question list` output. Coordination Kit 19 and 20 print
 * `{"schema": 1, "questions": [{"id", "role", "state", ...}]}`.
 */
export function normaliseQuestionList(raw) {
  if (
    !object(raw) ||
    raw.schema !== 1 ||
    !Array.isArray(raw.questions) ||
    !raw.questions.every(
      (question) =>
        object(question) &&
        text(question.id) &&
        text(question.role) &&
        text(question.state),
    )
  )
    throw new Error("Unexpected coordination-kit question list output");
  return raw.questions.map(({ id, role, state }) => ({ id, role, state }));
}

export function pendingQuestionRoles(ports, root) {
  const questions = normaliseQuestionList(
    ckJson(ports, root, ["question", "list", "--state", "pending"]),
  );
  return new Set(
    questions
      .filter((question) => question.state === "pending")
      .map((question) => question.role),
  );
}

/**
 * Normalise workspace wake output. `wake status`, `wake pause` and `wake resume`
 * each print `{"paused": BOOLEAN}`. `wake pause` waits for in-flight wakes.
 */
export function normaliseWakeState(raw) {
  if (!object(raw) || typeof raw.paused !== "boolean")
    throw new Error("Unexpected coordination-kit wake output");
  return raw.paused;
}

export function wakeControl(ports, root) {
  return {
    paused: () => normaliseWakeState(ckJson(ports, root, ["wake", "status"])),
    set: (_layout, paused) => {
      const args = ["wake", paused ? "pause" : "resume"];
      if (normaliseWakeState(ckJson(ports, root, args)) !== paused)
        throw new Error(`coordination-kit ${args.join(" ")} was not confirmed`);
    },
  };
}
