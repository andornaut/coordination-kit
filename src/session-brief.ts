import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";

import { ckJson, errorMessage, isObject, roleEntry } from "./coordination-cli.ts";
import { cliCommand, installedMessaging } from "./installed-kits.ts";
import type { Brief, Layout, Orientation, Ports, RoleList, Session } from "./types.ts";

export function checkpointFor({ handoffsDir }: Pick<Layout, "handoffsDir">, role: string): string {
  return resolve(handoffsDir, role, "current.md");
}

/** A path relative to the workspace root when it lies below the root, else the path. */
function fromRoot(root: string, path: string): string {
  const relativePath = relative(root, path);
  return relativePath && !relativePath.startsWith("..") ? relativePath : path;
}

/** A brief document, verbatim under a heading that names its kind and path, or nothing. */
function briefSection(root: string, kind: "App" | "Role", path: string | null): string {
  if (path === null) {
    return "";
  }
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`${kind} brief unreadable: ${path}: ${errorMessage(error)}`, { cause: error });
  }
  return `\n## ${kind} brief: ${fromRoot(root, path)}\n\n${text}`;
}

/**
 * Write or locate a role's startup brief. It carries only live facts: the role, harness,
 * conversation, registry revision, Coordination Kit command, checkpoint, worktree and working
 * directory and the hold or join instruction. The app brief and then the role's own brief follow
 * verbatim, each when Coordination Kit reports it.
 */
export function startupBrief(
  layout: Layout,
  roleList: RoleList,
  session: Session,
  held: boolean,
  write = false,
): Brief {
  const { root, stateDir } = layout;
  const { cli, reason } = installedMessaging(root);
  if (cli === undefined) {
    throw new Error(reason);
  }
  const command = cliCommand(cli, root);
  const { app, roleBrief } = roleEntry(roleList, session.role);
  const appBrief = roleList.apps[app]?.brief ?? null;
  const facts = [
    "Orientation only. Preserve native questions, WIP and independent holds.",
    // A fresh handoff target joins its role before anything else.
    ...(session.registered === false
      ? [
          "This conversation is not registered yet. " +
            `First run ${command} join ${session.role}, and keep the handoff hold.`,
        ]
      : []),
    `Role ${session.role} on ${session.harness}. Conversation ${session.id}. ` +
      `Registry revision ${roleList.revision}.`,
    `Use ${command}`,
    `Checkpoint ${fromRoot(root, checkpointFor(layout, session.role))}.`,
    `Native directory ${session.cwd}. Role worktree ${session.worktree}.`,
    held ? "Preserve the handoff hold." : "No handoff hold asserted by startup.",
    "Follow the registered scope and preserve active holds and pending decisions.",
    "",
  ].join("\n");
  const text = facts + briefSection(root, "App", appBrief) + briefSection(root, "Role", roleBrief);
  const hash = createHash("sha256").update(text).digest("hex");
  const briefsDir = resolve(stateDir, "session-briefs");
  const path = resolve(briefsDir, `${session.id}-${hash}.md`);
  if (write) {
    writeBrief([stateDir, briefsDir], path, text);
  }
  return { path, hash };
}

function writeBrief(directories: string[], path: string, text: string): void {
  for (const directory of directories) {
    if (!existsSync(directory)) {
      mkdirSync(directory, { mode: 0o700 });
      continue;
    }
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.()) {
      throw new Error("Brief directory is not an owned directory");
    }
  }
  if (!existsSync(path)) {
    writeFileSync(path, text, { flag: "wx", mode: 0o600 });
    return;
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.uid !== process.getuid?.() || readFileSync(path, "utf8") !== text) {
    throw new Error("Brief file is not an exact owned match");
  }
}

/** The `msg send --key` of a role's orientation for one brief. */
export function orientationKey(
  session: Pick<Session, "harness" | "id" | "role">,
  brief: Pick<Brief, "hash">,
): string {
  const digest = createHash("sha256")
    .update(
      JSON.stringify(["role-orientation", session.role, session.harness, session.id, brief.hash]),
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

/** The Coordination Kit message ID of a role's orientation for one brief. */
export function orientationId(
  session: Pick<Session, "harness" | "id" | "role">,
  brief: Pick<Brief, "hash">,
): string {
  return operatorMessageId(orientationKey(session, brief));
}

/** Send a role its orientation as the operator, through the Coordination Kit port. */
export function queueOrientation(
  ports: Ports,
  root: string,
  session: Pick<Session, "harness" | "id" | "role">,
  brief: Brief,
): Orientation {
  const id = orientationId(session, brief);
  try {
    // msg send stores the brief before attempting the guarded wake.
    const sent = ckJson(ports, root, [
      "msg",
      "send",
      "--to",
      session.role,
      "--key",
      orientationKey(session, brief),
      "--body-file",
      brief.path,
    ]);
    const message = isObject(sent) && isObject(sent.message) ? sent.message : {};
    const wake = isObject(sent) && isObject(sent.wake) ? sent.wake : {};
    return {
      id: typeof message.id === "string" ? message.id : id,
      state: (message.state as string | undefined) ?? "unknown",
      senderVerification: (message.senderVerification as string | undefined) ?? "unknown",
      wake: (wake.status as string | undefined) ?? "unknown",
      handling: "unverified",
    };
  } catch (error) {
    return {
      id,
      state: "unavailable",
      handling: "unverified",
      reason: `The store send outcome is unverified: ${errorMessage(error)}`,
      nextAction: `Check coordination-kit msg peek ${id} with the canonical coordinator root before any retry`,
    };
  }
}
