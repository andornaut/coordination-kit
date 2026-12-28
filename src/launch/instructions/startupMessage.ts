// The message that carries a session's startup instructions. The first copy in a conversation is
// whole. Later ones hold only what changed, because a resumed conversation has the earlier copy.
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";

import { sha256Hex } from "../../core/ids.ts";
import type { SessionList } from "../coordination.ts";
import { writePrivate } from "../sessions/privateFile.ts";
import type { Ports, Session, StartupInstructions, StartupMessage } from "../types.ts";
import { workspaceLayout } from "../workspace.ts";
import { queueStartupMessage, SESSIONS_LINE, sessionsLine } from "./startupInstructions.ts";

const REASONS = {
  start: "This session was started or resumed.",
  restart: "This session was restarted with session restart.",
  roster: "The sessions of your role changed.",
  move: "This session was moved to its working directory.",
  clear: "This conversation replaced the session's earlier one.",
  request: "Sent on request to a running session. It was not restarted.",
};
export type MessageReason = keyof typeof REASONS;

/** The last line, without which a crash cut the file short. */
const END = "End of the startup instructions.\n";

/** The start of a project or role instructions file in the startup instructions. */
const SECTION = /^(?=## (?:Project|Role) instructions: )/m;

/**
 * What changed from the text BEFORE to NOW: single facts and rules, and whole instructions files.
 */
function changes(before: string, now: string): string {
  const [oldFacts = "", ...oldSections] = before.split(SECTION);
  const [newFacts = "", ...newSections] = now.split(SECTION);
  const missing = (from: string, other: string) => {
    const lines = new Set(other.split("\n"));
    return from.split("\n").filter((line) => !lines.has(line));
  };
  const list = (title: string, lines: string[]) =>
    lines.length ? [[title, ...lines.map((line) => `- ${line}`)].join("\n")] : [];
  const heading = (section: string) => section.slice(0, section.indexOf("\n"));
  const kept = new Set(newSections.map(heading));
  const trimmedOld = new Set(oldSections.map((section) => section.trimEnd()));
  return [
    ...list("Now:", missing(newFacts, oldFacts)),
    ...list("Before:", missing(oldFacts, newFacts)),
    ...list(
      "No longer included:",
      oldSections.map(heading).filter((title) => !kept.has(title)),
    ),
    ...newSections
      .filter((section) => !trimmedOld.has(section.trimEnd()))
      .map((section) => section.trimEnd()),
  ].join("\n\n");
}

const sentCopy = (stateDir: string, conversation: string) =>
  resolve(stateDir, "startup-instructions", `${conversation}-sent.md`);

const isMessageOf = (conversation: string, file: string): boolean =>
  file.startsWith(`${conversation}-`) && file.endsWith(".message.md");

/** Forget what CONVERSATION was sent, so that it gets its instructions whole. */
export function forgetInstructions(stateDir: string, conversation: string): void {
  const directory = resolve(stateDir, "startup-instructions");
  const messages = existsSync(directory)
    ? readdirSync(directory).filter((file) => isMessageOf(conversation, file))
    : [];
  for (const path of [
    sentCopy(stateDir, conversation),
    ...messages.map((file) => resolve(directory, file)),
  ]) {
    rmSync(path, { force: true });
  }
}

/**
 * Whether the role of a session has other sessions now than the last message of its conversation
 * named.
 */
export function sessionsChanged(
  sessionList: SessionList,
  { conversation, name }: Pick<Session, "conversation" | "name">,
): boolean {
  const sent = sentCopy(workspaceLayout(sessionList).stateDir, conversation);
  if (!existsSync(sent)) {
    return false;
  }
  const known = readFileSync(sent, "utf8")
    .split("\n")
    .find((line) => line.startsWith(SESSIONS_LINE));
  return (known ?? null) !== sessionsLine(sessionList, name);
}

/** Send SESSION its startup instructions, or the message that already carried this text. */
export async function sendStartupMessage(
  ports: Ports,
  sessionList: SessionList,
  session: Pick<Session, "conversation" | "harness" | "name">,
  instructions: StartupInstructions,
  reason: MessageReason,
): Promise<StartupMessage> {
  const { root, stateDir } = workspaceLayout(sessionList);
  const directory = resolve(stateDir, "startup-instructions");
  const { conversation } = session;
  const sent = sentCopy(stateDir, conversation);
  const path = resolve(directory, `${conversation}-${instructions.hash}.message.md`);
  const text = readFileSync(instructions.path, "utf8");
  const known = existsSync(sent) ? readFileSync(sent, "utf8") : text;
  const changed = known === text ? "" : changes(known, text);
  const isMessage = (file: string) => isMessageOf(conversation, file);
  if (known !== text && !changed) {
    // Only spacing or the order of lines differs, so the last message stands for this text too.
    const last = readdirSync(directory).find(isMessage);
    if (last !== undefined) {
      renameSync(resolve(directory, last), path);
    }
  }
  // A retry sends the same message, whose key keeps it from arriving twice.
  if (!existsSync(path) || !readFileSync(path, "utf8").endsWith(END)) {
    const [opening, body] = !changed
      ? [
          // The time makes the message of a conversation that began again a new one.
          `These are your startup instructions of ${new Date(ports.now?.() ?? Date.now()).toISOString()}. ` +
            "They need no reply.",
          text.trimEnd(),
        ]
      : [
          `Your startup instructions changed since your copy of ${statSync(sent).mtime.toISOString()}. ` +
            "Only the changes follow, and they need no reply.",
          changed,
        ];
    const copy = `The latest copy is in ${sent}: read it again after a context compaction.`;
    writePrivate(path, `${REASONS[reason]} ${opening} ${copy}\n\n${body}\n\n${END}`);
    for (const file of readdirSync(directory)) {
      if (isMessage(file) && file !== basename(path)) {
        rmSync(resolve(directory, file), { force: true });
      }
    }
  }
  const hash = sha256Hex(readFileSync(path));
  const startupMessage = await queueStartupMessage(ports, root, session, { path, hash });
  if (
    startupMessage.state !== "unverified" &&
    (!existsSync(sent) || readFileSync(sent, "utf8") !== text)
  ) {
    writePrivate(sent, text);
  }
  return startupMessage;
}
