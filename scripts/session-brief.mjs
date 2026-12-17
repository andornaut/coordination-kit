import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { renderBrief, roleContract } from "./role-catalog.mjs";
import { installedMessaging } from "./role-tools.mjs";
import { appForRole, plan } from "./session-plan.mjs";

export function checkpointFor({ handoffsDir }, role) {
  return resolve(handoffsDir, role, "current.md");
}

export function startupBrief(
  layout,
  roleList,
  catalog,
  session,
  tools,
  held,
  write = false,
  settings,
) {
  const { root, stateDir } = layout;
  const workspaceScope =
    roleContract(catalog, session.role).scope === "workspace";
  const app = appForRole(roleList.roles[session.role]);
  const contacts = [];
  const unavailableContacts = [];
  for (const role of Object.keys(roleList.roles).sort()) {
    try {
      const contactApp = appForRole(roleList.roles[role]);
      if (!workspaceScope && contactApp !== null && contactApp !== app)
        continue;
      const { harness, id, cwd, worktree } = plan(
        roleList,
        { roles: [role], settings },
        [],
        [],
      )[0];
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
  const text =
    "Orientation only. Preserve native questions, WIP and independent holds.\n" +
    renderBrief(catalog, {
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
      tools: tools.capabilities,
    }) +
    (unavailableContacts.length
      ? `Unavailable role contacts: ${unavailableContacts.join(", ")}. Use supported owner reconciliation.\n`
      : "");
  const hash = createHash("sha256").update(text).digest("hex");
  const briefsDir = resolve(stateDir, "session-briefs");
  const path = resolve(briefsDir, `${session.id}-${hash}.md`);
  if (write) writeBrief([stateDir, briefsDir], path, text);
  return { path, hash };
}

function writeBrief(directories, path, text) {
  for (const directory of directories) {
    if (!existsSync(directory)) {
      mkdirSync(directory, { mode: 0o700 });
      continue;
    }
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.uid !== process.getuid())
      throw new Error("Brief directory is not an owned directory");
  }
  if (!existsSync(path)) {
    writeFileSync(path, text, { flag: "wx", mode: 0o600 });
    return;
  }
  const stat = lstatSync(path);
  if (
    !stat.isFile() ||
    stat.uid !== process.getuid() ||
    readFileSync(path, "utf8") !== text
  )
    throw new Error("Brief file is not an exact owned match");
}

export function orientationId(session, brief) {
  const bytes = createHash("sha256")
    .update(
      JSON.stringify([
        "role-orientation",
        session.role,
        session.harness,
        session.id,
        brief.hash,
      ]),
    )
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function queueOrientation(
  root,
  session,
  brief,
  invoke = (args) =>
    JSON.parse(
      execFileSync(process.execPath, args, {
        encoding: "utf8",
        timeout: 30000,
        maxBuffer: 65536,
        stdio: ["ignore", "pipe", "ignore"],
      }),
    ),
) {
  const id = orientationId(session, brief);
  try {
    const messaging = installedMessaging(root);
    if (messaging.status !== "available") throw new Error(messaging.reason);
    // msg send stores the brief before attempting the guarded wake.
    const sent = invoke([
      messaging.cli,
      "--root",
      root,
      "msg",
      "send",
      id,
      "--to",
      session.role,
      "--body-file",
      brief.path,
    ]);
    return {
      id,
      state: sent.message?.state ?? "unknown",
      senderVerification: sent.message?.senderVerification ?? "unknown",
      wake: sent.wake?.status ?? "unknown",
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
