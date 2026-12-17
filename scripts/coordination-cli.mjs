import { spawnSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { installedMessaging } from "./role-tools.mjs";

// Workspace Kit reads Coordination Kit state only through the installed CLI.
// Each normalise function below is the one place that knows a command's JSON shape.
// CLEANUP (added 2026-12-17): the role list and wakes shapes are assumptions. Confirm
// them against the Coordination Kit 20 candidate, then remove the "Assumed" notes.

const HARNESSES = ["claude", "codex"];
const object = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value) => typeof value === "string" && value.length > 0;
const optionalText = (value) =>
  value === undefined || value === null || text(value);

/** The default CLI port: run the workspace's installed Coordination Kit. */
export function installedCk(timeout = 30000) {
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
 * Normalise `role list` output. Assumed Coordination Kit 20 shape:
 *
 *   {"revision": N, "roles": [{"address", "app", "role", "default", "harness",
 *     "conversations": {"claude", "codex"}, "worktree", "cwd", "controlSocket"}]}
 *
 * `app` and `role` may be null, conversation IDs may be null or absent, and
 * `controlSocket` is optional. Returns `{revision, roles}` keyed by address.
 */
export function normaliseRoleList(raw) {
  const invalid = (detail) =>
    new Error(`Unexpected coordination-kit role list output: ${detail}`);
  if (!object(raw) || !Number.isSafeInteger(raw.revision) || raw.revision < 0)
    throw invalid("revision");
  if (!Array.isArray(raw.roles)) throw invalid("roles");
  const roles = {};
  for (const entry of raw.roles) {
    if (!object(entry) || !text(entry.address)) throw invalid("address");
    const { address, conversations } = entry;
    if (Object.hasOwn(roles, address)) throw invalid(`duplicate ${address}`);
    if (
      !optionalText(entry.app) ||
      !optionalText(entry.role) ||
      typeof entry.default !== "boolean" ||
      !HARNESSES.includes(entry.harness) ||
      !object(conversations) ||
      !HARNESSES.every((harness) => optionalText(conversations[harness])) ||
      !text(entry.worktree) ||
      !text(entry.cwd) ||
      !(
        entry.controlSocket == null ||
        (text(entry.controlSocket) && isAbsolute(entry.controlSocket))
      )
    )
      throw invalid(address);
    roles[address] = {
      address,
      app: entry.app ?? null,
      role: entry.role ?? null,
      default: entry.default,
      harness: entry.harness,
      conversations: {
        claude: conversations.claude ?? null,
        codex: conversations.codex ?? null,
      },
      worktree: entry.worktree,
      cwd: entry.cwd,
      controlSocket: entry.controlSocket ?? null,
    };
  }
  return { revision: raw.revision, roles };
}

/** Read the role list. Callers fence on its revision by reading it again. */
export function readRoleList(ports, root) {
  return normaliseRoleList(ckJson(ports, root, ["role", "list"]));
}

export function requireRole(roleList, role) {
  if (!Object.hasOwn(roleList.roles, role))
    throw new Error(`no registered role named ${role}`);
  return role;
}

/** The apps that selected roles belong to. */
export function appsForRoles(roleList, roles) {
  return [
    ...new Set(
      roles.map((role) => roleList.roles[role]?.app).filter((app) => app),
    ),
  ].sort();
}

/** The one Codex control socket the role list reports, or null without Codex roles. */
export function controlSocket(roleList) {
  const sockets = new Set(
    Object.values(roleList.roles)
      .map((entry) => entry.controlSocket)
      .filter((socket) => socket !== null),
  );
  if (sockets.size > 1)
    throw new Error(
      "Coordination Kit reported more than one Codex control socket",
    );
  return [...sockets][0] ?? null;
}

/**
 * Normalise `question list` output. Coordination Kit 19 prints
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
 * Normalise workspace wake output. Assumed Coordination Kit 20 commands
 * `wakes status`, `wakes pause` and `wakes resume` each print `{"paused": BOOLEAN}`.
 */
export function normaliseWakeState(raw) {
  if (!object(raw) || typeof raw.paused !== "boolean")
    throw new Error("Unexpected coordination-kit wakes output");
  return raw.paused;
}

export function wakeControl(ports, root) {
  return {
    paused: () => normaliseWakeState(ckJson(ports, root, ["wakes", "status"])),
    set: (_layout, paused) => {
      const args = ["wakes", paused ? "pause" : "resume"];
      if (normaliseWakeState(ckJson(ports, root, args)) !== paused)
        throw new Error(`coordination-kit ${args.join(" ")} was not confirmed`);
    },
  };
}
