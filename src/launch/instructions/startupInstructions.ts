import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { ckJson, crewEntry, sessionEntry, workspaceLayout } from "../coordinationCli.ts";
import { deliverySources } from "../delivery/deliveryRunner.ts";
import { kitCommands } from "../delivery/installedKits.ts";
import { settleInstructions } from "./owedInstructions.ts";
import { writePrivate } from "../sessions/privateFile.ts";
import { harnessMode } from "../sessions/plan.ts";
import { kitCommand, workspaceCommand } from "../panes/shellQuote.ts";
import type {
  CrewList,
  Ports,
  Session,
  StartupInstructions,
  StartupMessage,
  Work,
  WorkspaceSettings,
} from "../types.ts";
import { errorMessage, isObject } from "../values.ts";

/** How the line of crewLine starts. */
export const CREW_LINE = "Other sessions of the crew: ";

/** An instructions file, verbatim under a heading that names its kind and path, or nothing. */
function instructionsSection(kind: "App" | "Crew", path: string | null): string {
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
  return (
    `\n## ${kind} instructions: ${path}\n\n` +
    `Relative links in this section start from ${dirname(path)}.\n\n${text}`
  );
}

/** The line that names the other sessions of the crew of the session NAME, or null when it has none. */
export function crewLine(crewList: CrewList, name: string): string | null {
  const others = crewEntry(crewList, sessionEntry(crewList, name).crew)
    .sessions.filter((other) => other !== name)
    .map((other) => {
      const { harness, lead } = sessionEntry(crewList, other);
      return `${other} (${harness}${lead ? ", lead" : ""})`;
    });
  return others.length ? `${CREW_LINE}${others.join(", ")}.` : null;
}

/**
 * Write a session's startup instructions: facts and commands, and then the app and the crew instructions
 * verbatim, each when Coordination Kit reports it. The general rules are Coordination Kit's, whose
 * command prints them.
 */
export function startupInstructions(
  { crewList, settings }: { crewList: CrewList; settings: WorkspaceSettings },
  session: Pick<Session, "conversation" | "crew" | "cwd" | "harness" | "lead" | "name">,
  { items, lost }: Work,
): StartupInstructions {
  const { root, stateDir } = workspaceLayout(crewList);
  const { conversation, cwd, harness, lead, name } = session;
  const crew = crewEntry(crewList, session.crew);
  const delivery = deliverySources(root, crewList, settings).length > 0;
  const others = crewLine(crewList, name);
  const taken = lost.map(({ item, session: taker }) => `${item} (${taker})`);
  const facts = [
    `Session ${name} of crew ${crew.address}, on ${harness}. It has joined the crew: do not run crew join.`,
    lead
      ? "You lead the crew: its messages come to you, unless they name another session or its item."
      : `${crew.sessions[0]} leads the crew, and the crew's messages go there.`,
    ...(others === null ? [] : [others]),
    `Working directory: ${cwd}`,
    `Permission mode: ${harnessMode(settings, harness)}.`,
    ...(harness === "codex" && crew.codexNativeCwd !== cwd
      ? [
          `The Codex app lists this conversation under ${crew.codexNativeCwd}. ` +
            "Work only in the working directory.",
        ]
      : []),
    `Your work items: ${items.join(", ") || "none"}.`,
    ...(taken.length
      ? [`Taken by other sessions since your last start: ${taken.join(", ")}.`]
      : []),
    "",
    ...kitCommands(root, delivery),
    `For the rules of your work, run ${kitCommand(root, "coordination-kit", "crew join --instructions")}, ` +
      "now and after a context compaction.",
    "When the user asks for the status, or what is live, in progress or next, run " +
      `${workspaceCommand(root, `status ${crew.app}`)}, and for how to report it, ` +
      `${workspaceCommand(root, "status --instructions")}.`,
    ...(harness === "vibe" ? ["Messages do not wake you: collect them with msg inbox."] : []),
    "",
  ].join("\n");
  const text =
    facts +
    instructionsSection("App", crewList.apps[crew.app]?.instructions ?? null) +
    instructionsSection("Crew", crew.instructions);
  const hash = createHash("sha256").update(text).digest("hex");
  const instructionsDir = resolve(stateDir, "startup-instructions");
  // A stable name, because the /clear hook of a running session reads it; see writeLaunchSettings.
  const path = resolve(instructionsDir, `${conversation}.md`);
  mkdirSync(instructionsDir, { recursive: true, mode: 0o700 });
  // A crash can leave a file without its whole text.
  if (!existsSync(path) || readFileSync(path, "utf8") !== text) {
    writePrivate(path, text);
  }
  return { path, hash };
}

/** The `msg send --key` of the startup message for one version of a session's instructions. */
function startupMessageKey(
  session: Pick<Session, "conversation" | "harness" | "name">,
  instructions: Pick<StartupInstructions, "hash">,
): string {
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        "startup-instructions",
        session.name,
        session.harness,
        session.conversation,
        instructions.hash,
      ]),
    )
    .digest("hex");
  return `startup-message:${digest}`;
}

// Coordination Kit names a keyed message with the UUIDv5, in the URL namespace, of
// `coordination-kit:msg:SENDER:KEY`. Workspace Kit sends as the operator.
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

/** The Coordination Kit message ID of the startup message for one version of a session's instructions. */
function startupMessageId(
  session: Pick<Session, "conversation" | "harness" | "name">,
  instructions: Pick<StartupInstructions, "hash">,
): string {
  return operatorMessageId(startupMessageKey(session, instructions));
}

/** Send a session its startup message as the operator, through the Coordination Kit port. */
export function queueStartupMessage(
  ports: Ports,
  root: string,
  session: Pick<Session, "conversation" | "harness" | "name">,
  instructions: StartupInstructions,
): StartupMessage {
  const id = startupMessageId(session, instructions);
  try {
    // msg send stores the instructions before attempting the wake.
    const sent = ckJson(ports, root, [
      "msg",
      "send",
      "--session",
      session.name,
      "--key",
      startupMessageKey(session, instructions),
      "--body-file",
      instructions.path,
    ]);
    const message = isObject(sent) && isObject(sent.message) ? sent.message : {};
    const wake = isObject(sent) && isObject(sent.wake) ? sent.wake : {};
    const { state } = message;
    if (state !== "sent" && state !== "taken" && state !== "closed") {
      throw new Error("coordination-kit msg send did not report a stored message");
    }
    if (session.harness === "vibe" && message.id !== id) {
      throw new Error(
        "The startup message of a Vibe session did not return its exact stored message receipt",
      );
    }
    settleInstructions(workspaceLayout({ root }).stateDir, session.conversation);
    return {
      id: typeof message.id === "string" ? message.id : id,
      state,
      senderVerification: (message.senderVerification as string | undefined) ?? "unknown",
      wake: (wake.status as string | undefined) ?? "unknown",
      ...(session.harness === "vibe" && state !== "closed" && wake.status !== "accepted"
        ? { nextAction: "Vibe gets no wakes: tell the session to run coordination-kit msg inbox" }
        : {}),
    };
  } catch (error) {
    return {
      id,
      state: "unverified",
      reason: `It is unknown whether the message was stored: ${errorMessage(error)}`,
    };
  }
}
