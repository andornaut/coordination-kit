import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

import { ckJson, crewEntry, sessionEntry, workspaceLayout } from "./coordination-cli.ts";
import { deliverySources } from "./delivery-runner.ts";
import { kitCommands, kitVersionLine } from "./installed-kits.ts";
import { settleInstructions } from "./owed-instructions.ts";
import { writePrivate } from "./private-file.ts";
import { sendInstructionsAction } from "./problems.ts";
import type {
  CrewList,
  Orientation,
  Ports,
  Session,
  StartupInstructions,
  Work,
  WorkspaceSettings,
} from "./types.ts";
import { errorMessage, isObject } from "./values.ts";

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
 * Write a session's startup instructions. They carry only facts and commands: the session, its crew with
 * its lead and other sessions, its items, the kits' commands and the working directory. The app
 * instructions and then the crew instructions follow verbatim, each when Coordination Kit reports it. The
 * general rules are Coordination Kit's, in the managed section of AGENTS.md.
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
    `Session ${name} of crew ${crew.address}, on ${harness}.`,
    lead
      ? "You lead the crew: its messages come to you, unless they name another session or its item."
      : `${crew.sessions[0]} leads the crew, and the crew's messages go there.`,
    ...(others === null ? [] : [others]),
    `Working directory: ${cwd}`,
    `Permission mode: ${settings[harness].mode}.`,
    ...(harness === "codex" && crew.codexNativeCwd !== cwd
      ? [`The conversation's own directory is ${crew.codexNativeCwd}, which only groups it.`]
      : []),
    `Your work items: ${items.join(", ") || "none"}.`,
    ...(taken.length
      ? [`Taken by other sessions since your last start: ${taken.join(", ")}.`]
      : []),
    "",
    `Kit versions: ${kitVersionLine(root, delivery)}.`,
    ...kitCommands(root, delivery),
    "Each command prints the next one.",
    ...(harness === "mistral" ? ["Messages do not wake you: collect them with msg inbox."] : []),
    "",
  ].join("\n");
  const text =
    facts +
    instructionsSection("App", crewList.apps[crew.app]?.instructions ?? null) +
    instructionsSection("Crew", crew.instructions);
  const hash = createHash("sha256").update(text).digest("hex");
  const instructionsDir = resolve(stateDir, "session-instructions");
  const path = resolve(instructionsDir, `${conversation}-${hash}.md`);
  mkdirSync(instructionsDir, { recursive: true, mode: 0o700 });
  // A crash can leave a file without its whole text.
  if (!existsSync(path) || readFileSync(path, "utf8") !== text) {
    writePrivate(path, text);
  }
  for (const file of readdirSync(instructionsDir)) {
    if (
      file !== basename(path) &&
      file.startsWith(`${conversation}-`) &&
      /^[0-9a-f]{64}\.md$/.test(file.slice(conversation.length + 1))
    ) {
      rmSync(resolve(instructionsDir, file), { force: true });
    }
  }
  return { path, hash };
}

/** The `msg send --key` of a session's orientation for one version of its startup instructions. */
export function orientationKey(
  session: Pick<Session, "conversation" | "harness" | "name">,
  instructions: Pick<StartupInstructions, "hash">,
): string {
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        "session-instructions",
        session.name,
        session.harness,
        session.conversation,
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

/** The Coordination Kit message ID of a session's orientation for one version of its instructions. */
export function orientationId(
  session: Pick<Session, "conversation" | "harness" | "name">,
  instructions: Pick<StartupInstructions, "hash">,
): string {
  return operatorMessageId(orientationKey(session, instructions));
}

/**
 * Send a session its orientation as the operator, through the Coordination Kit port. With FYI it is for
 * information only: it wakes nobody, and the session reads it at its next inbox check.
 */
export function queueOrientation(
  ports: Ports,
  root: string,
  session: Pick<Session, "conversation" | "harness" | "name">,
  instructions: StartupInstructions,
  fyi = false,
): Orientation {
  const id = orientationId(session, instructions);
  try {
    // msg send stores the instructions before attempting the wake.
    const sent = ckJson(ports, root, [
      "msg",
      "send",
      "--session",
      session.name,
      "--key",
      orientationKey(session, instructions),
      "--body-file",
      instructions.path,
      ...(fyi ? ["--fyi"] : []),
    ]);
    const message = isObject(sent) && isObject(sent.message) ? sent.message : {};
    const wake = isObject(sent) && isObject(sent.wake) ? sent.wake : {};
    if (
      session.harness === "mistral" &&
      (message.id !== id || !["sent", "taken", "closed"].includes(String(message.state)))
    ) {
      throw new Error("Mistral orientation did not return its exact stored message receipt");
    }
    settleInstructions(workspaceLayout({ root }).stateDir, session.conversation);
    return {
      id: typeof message.id === "string" ? message.id : id,
      state: (message.state as string | undefined) ?? "unknown",
      senderVerification: (message.senderVerification as string | undefined) ?? "unknown",
      wake: (wake.status as string | undefined) ?? (fyi ? "none" : "unknown"),
      handling: "unverified",
      ...(session.harness === "mistral" &&
      !fyi &&
      (message.state === "sent" || message.state === "taken") &&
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
      nextAction: sendInstructionsAction(session.name),
    };
  }
}
