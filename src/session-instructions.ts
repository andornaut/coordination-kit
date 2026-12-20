import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";

import { ckJson, errorMessage, isObject, roleEntry } from "./coordination-cli.ts";
import { cliCommand, coordinationCommand, installedMessaging } from "./installed-kits.ts";
import type {
  Layout,
  Orientation,
  Ports,
  RoleList,
  Session,
  StartupInstructions,
} from "./types.ts";

/** A path relative to the workspace root when it lies below the root, else the path. */
function fromRoot(root: string, path: string): string {
  const relativePath = relative(root, path);
  return relativePath && !relativePath.startsWith("..") ? relativePath : path;
}

/** An instructions file, verbatim under a heading that names its kind and path, or nothing. */
function instructionsSection(root: string, kind: "App" | "Role", path: string | null): string {
  if (path === null) {
    return "";
  }
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`${kind} instructions unreadable: ${path}: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  return `\n## ${kind} instructions: ${fromRoot(root, path)}\n\n${text}`;
}

/**
 * Write or locate a role's startup instructions. They carry only live facts: the role, harness,
 * conversation, registry revision, Coordination Kit command, the sources of its state, working
 * directory and the hold or role join instruction. The app instructions and then the role
 * instructions follow verbatim, each when Coordination Kit reports it.
 */
export function startupInstructions(
  layout: Layout,
  roleList: RoleList,
  session: Session,
  held: boolean,
  write = false,
): StartupInstructions {
  const { root, stateDir } = layout;
  const { cli, reason } = installedMessaging(root);
  if (cli === undefined) {
    throw new Error(reason);
  }
  const command = cliCommand(cli, root);
  const { app, codexNativeCwd, roleInstructions } = roleEntry(roleList, session.role);
  const appInstructions = roleList.apps[app]?.instructions ?? null;
  const facts = [
    "Startup orientation. Follow the registered scope; keep pending questions, WIP and holds.",
    // A fresh handoff target joins its role before anything else.
    ...(session.registered === false
      ? session.harness === "mistral"
        ? [
            "Fresh Vibe handoff target. Its session_start hook joins the role. Keep the handoff hold.",
          ]
        : [
            `Not registered yet: first run ${command} role join ${session.role} and keep the handoff hold.`,
          ]
      : []),
    `Role ${session.role} on ${session.harness}, conversation ${session.id}, ` +
      `registry revision ${roleList.revision}.`,
    `CLI: ${command}`,
    `State: git worktree list, work list and status ${session.role}.`,
    `Working directory: ${session.cwd}`,
    ...(session.harness === "codex" && codexNativeCwd && codexNativeCwd !== session.cwd
      ? [
          "Codex groups this conversation under the workspace. " +
            "Set the registered working directory explicitly on every repository command.",
        ]
      : []),
    ...(session.harness === "mistral"
      ? [
          `${held ? "After handoff completion, collect" : "Collect"} pending messages manually ` +
            `with ${command} msg inbox.`,
        ]
      : []),
    ...(held ? ["Keep the handoff hold."] : []),
    "",
  ].join("\n");
  const text =
    facts +
    instructionsSection(root, "App", appInstructions) +
    instructionsSection(root, "Role", roleInstructions);
  const hash = createHash("sha256").update(text).digest("hex");
  const instructionsDir = resolve(stateDir, "session-instructions");
  const path = resolve(instructionsDir, `${session.id}-${hash}.md`);
  if (write) {
    writeInstructions([stateDir, instructionsDir], path, text);
  }
  return { path, hash };
}

/** One initial user prompt for a newly launched held target. The inbox remains held. */
export function handoffLaunchPrompt(
  root: string,
  session: Session,
  handoff: string,
  instructions: StartupInstructions,
): string {
  const ck = coordinationCommand(root);
  return [
    `Prepare handoff ${handoff} as target role ${session.role}, conversation ${session.id}, ` +
      `in workspace ${JSON.stringify(root)}.`,
    `Read the startup instructions at ${JSON.stringify(instructions.path)} and the workspace-handoff skill.`,
    `Check ${ck} handoff show ${handoff} before proceeding and verify this role and target harness.`,
    session.harness === "mistral"
      ? "Your Vibe session_start hook joins the target. Verify its recorded native conversation."
      : `Run ${ck} role join ${session.role} from this target session.`,
    "Read the handoff again and verify this exact target conversation is recorded.",
    "Keep the handoff hold, pending questions, independent holds and work in progress.",
    "Follow the target steps of the workspace-handoff skill within the authorized handoff scope. " +
      "A source note is optional; recover readiness only at a verified safe boundary. " +
      "Use the skill's deterministic coordinating target selection. Only that target drives " +
      "send and completion after all selected roles are ready. " +
      "Other targets prepare their own role and await completion. " +
      "Collect the inbox and resume approved role work only after completion.",
  ].join(" ");
}

function writeInstructions(directories: string[], path: string, text: string): void {
  for (const directory of directories) {
    if (!existsSync(directory)) {
      mkdirSync(directory, { mode: 0o700 });
      continue;
    }
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.()) {
      throw new Error("Instructions directory is not an owned directory");
    }
  }
  if (!existsSync(path)) {
    writeFileSync(path, text, { flag: "wx", mode: 0o600 });
    return;
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.uid !== process.getuid?.() || readFileSync(path, "utf8") !== text) {
    throw new Error("Instructions file is not an exact owned match");
  }
}

/** The `msg send --key` of a role's orientation for one version of its startup instructions. */
export function orientationKey(
  session: Pick<Session, "harness" | "id" | "role">,
  instructions: Pick<StartupInstructions, "hash">,
): string {
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        "role-orientation",
        session.role,
        session.harness,
        session.id,
        instructions.hash,
      ]),
    )
    .digest("hex");
  return `orientation:${digest}`;
}

// Coordination Kit names a keyed message with the UUIDv5, in the URL namespace,
// of `coordination-kit:msg:SENDER:KEY`. Workspace Kit sends as the operator.
const URL_NAMESPACE = Buffer.from("6ba7b8119dad11d180b400c04fd430c8", "hex");

/** The ID Coordination Kit gives an operator message sent with `--key KEY`. */
export function operatorMessageId(key: string): string {
  const bytes = createHash("sha1")
    .update(URL_NAMESPACE)
    .update(`coordination-kit:msg:coordination-kit/operator:${key}`)
    .digest()
    .subarray(0, 16);
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x50, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The Coordination Kit message ID of a role's orientation for one version of its instructions. */
export function orientationId(
  session: Pick<Session, "harness" | "id" | "role">,
  instructions: Pick<StartupInstructions, "hash">,
): string {
  return operatorMessageId(orientationKey(session, instructions));
}

/** Send a role its orientation as the operator, through the Coordination Kit port. */
export function queueOrientation(
  ports: Ports,
  root: string,
  session: Pick<Session, "harness" | "id" | "role">,
  instructions: StartupInstructions,
): Orientation {
  const id = orientationId(session, instructions);
  try {
    // msg send stores the instructions before attempting the guarded wake.
    const sent = ckJson(ports, root, [
      "msg",
      "send",
      "--to",
      session.role,
      "--key",
      orientationKey(session, instructions),
      "--body-file",
      instructions.path,
    ]);
    const message = isObject(sent) && isObject(sent.message) ? sent.message : {};
    const wake = isObject(sent) && isObject(sent.wake) ? sent.wake : {};
    if (
      session.harness === "mistral" &&
      (message.id !== id ||
        message.to !== session.role ||
        !["sent", "delivered", "handled", "superseded"].includes(String(message.state)))
    ) {
      throw new Error("Mistral orientation did not return its exact stored message receipt");
    }
    return {
      id: typeof message.id === "string" ? message.id : id,
      state: (message.state as string | undefined) ?? "unknown",
      senderVerification: (message.senderVerification as string | undefined) ?? "unknown",
      wake: (wake.status as string | undefined) ?? "unknown",
      handling: "unverified",
      ...(session.harness === "mistral" &&
      (message.state === "sent" || message.state === "delivered") &&
      wake.status !== "accepted"
        ? { nextAction: "Run coordination-kit msg inbox from the verified Mistral session" }
        : {}),
    };
  } catch (error) {
    return {
      id,
      state: "unavailable",
      handling: "unverified",
      reason: `The store send outcome is unverified: ${errorMessage(error)}`,
      nextAction: `Check coordination-kit msg show ${id} with the canonical coordinator root before any retry`,
    };
  }
}
