import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { isObject, roleEntry } from "./coordination-cli.ts";
import { renderBrief, roleContract } from "./role-catalog.ts";
import { installedMessaging } from "./role-tools.ts";
import { appForRole, plan } from "./session-plan.ts";
import type {
  Brief,
  Layout,
  Orientation,
  RoleList,
  Session,
  SessionSettings,
  ToolSummary,
} from "./types.ts";

export function checkpointFor({ handoffsDir }: Pick<Layout, "handoffsDir">, role: string): string {
  return resolve(handoffsDir, role, "current.md");
}

export function startupBrief(
  layout: Layout,
  roleList: RoleList,
  catalog: unknown,
  session: Session,
  tools: ToolSummary | undefined,
  held: boolean,
  write = false,
  settings?: SessionSettings,
): Brief {
  const { root, stateDir } = layout;
  const workspaceScope = roleContract(catalog, session.role).scope === "workspace";
  const app = appForRole(roleEntry(roleList, session.role));
  const contacts = [];
  const unavailableContacts = [];
  for (const role of Object.keys(roleList.roles).sort()) {
    try {
      const contactApp = appForRole(roleEntry(roleList, role));
      if (!workspaceScope && contactApp !== null && contactApp !== app) {
        continue;
      }
      const [planned] = plan(roleList, { roles: [role], settings }, [], []);
      if (planned === undefined) {
        throw new Error(`${role}: not planned`);
      }
      const { cwd, harness, id, worktree } = planned;
      contacts.push({
        role,
        harness,
        id,
        cwd,
        worktree,
        checkpoint: checkpointFor(layout, role),
      });
    } catch {
      unavailableContacts.push(role);
    }
  }
  // A fresh handoff target joins its role before anything else.
  const join =
    session.registered === false
      ? "This conversation is not registered yet. " +
        `First run coordination-kit --root ${root} join ${session.role}, ` +
        "and keep the handoff hold.\n"
      : "";
  const text = `Orientation only. Preserve native questions, WIP and independent holds.\n${join}${renderBrief(
    catalog,
    {
      root,
      role: session.role,
      harness: session.harness,
      id: session.id,
      cwd: session.cwd,
      worktree: session.worktree,
      registryRevision: roleList.revision,
      checkpoint: checkpointFor(layout, session.role),
      held,
      contacts,
      tools: tools?.capabilities,
    },
  )}${
    unavailableContacts.length
      ? `Unavailable role contacts: ${unavailableContacts.join(", ")}. Use supported owner reconciliation.\n`
      : ""
  }`;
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

// Workspace Kit sends as the operator, never as the calling conversation.
const sendJson = (args: string[]): unknown => {
  const env = { ...process.env };
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CODEX_THREAD_ID;
  return JSON.parse(
    execFileSync(process.execPath, args, {
      encoding: "utf8",
      env,
      maxBuffer: 65536,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 30000,
    }),
  );
};

export function queueOrientation(
  root: string,
  session: Pick<Session, "harness" | "id" | "role">,
  brief: Brief,
  invoke: (args: string[]) => unknown = sendJson,
): Orientation {
  const id = orientationId(session, brief);
  try {
    const messaging = installedMessaging(root);
    if (messaging.cli === undefined) {
      throw new Error(messaging.reason);
    }
    // msg send stores the brief before attempting the guarded wake.
    const sent = invoke([
      messaging.cli,
      "--root",
      root,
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
  } catch {
    return {
      id,
      state: "unavailable",
      handling: "unverified",
      reason: "The store send outcome is unverified",
      nextAction: `Check coordination-kit msg peek ${id} with the canonical coordinator root before any retry`,
    };
  }
}
