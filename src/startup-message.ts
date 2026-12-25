// The message that carries a session's startup instructions. The first copy in a conversation is whole.
// Later ones hold only what changed, because a resumed conversation has the earlier copy.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";

import { workspaceLayout } from "./coordination-cli.ts";
import { writePrivate } from "./private-file.ts";
import { CREW_LINE, crewLine, queueStartupMessage } from "./session-instructions.ts";
import type { CrewList, Ports, Session, StartupInstructions, StartupMessage } from "./types.ts";

const REASONS = {
  start: "Workspace Kit started or resumed this session.",
  restart: "Workspace Kit restarted this session with workspace-kit restart.",
  crew: "The sessions of your crew changed.",
  move: "Workspace Kit moved this session to its checkout.",
  clear: "This conversation replaced the session's earlier one.",
  request: "Sent on request to a running session. It was not restarted.",
};
export type MessageReason = keyof typeof REASONS;

/** The last line, without which a crash cut the file short. */
const END = "End of the startup instructions.\n";

/** The start of an app or crew instructions file in the startup instructions. */
const SECTION = /^(?=## (?:App|Crew) instructions: )/m;

/** What changed from the text BEFORE to NOW: single facts and rules, and whole instructions files. */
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
  return [
    ...list("Now:", missing(newFacts, oldFacts)),
    ...list("Before:", missing(oldFacts, newFacts)),
    ...list(
      "No longer included:",
      oldSections.map(heading).filter((title) => !kept.has(title)),
    ),
    ...newSections
      .filter((section) => !oldSections.some((old) => old.trimEnd() === section.trimEnd()))
      .map((section) => section.trimEnd()),
  ].join("\n\n");
}

const sentCopy = (stateDir: string, conversation: string) =>
  resolve(stateDir, "session-instructions", `${conversation}-sent.md`);

/** Whether the crew of a session has other sessions now than the last message of its conversation named. */
export function crewChanged(
  crewList: CrewList,
  { conversation, name }: Pick<Session, "conversation" | "name">,
): boolean {
  const sent = sentCopy(workspaceLayout(crewList).stateDir, conversation);
  if (!existsSync(sent)) {
    return false;
  }
  const known = readFileSync(sent, "utf8")
    .split("\n")
    .find((line) => line.startsWith(CREW_LINE));
  return (known ?? null) !== crewLine(crewList, name);
}

/** Whether only the kit versions differ between two texts, which no session has to act on. */
function sameButVersions(before: string, now: string): boolean {
  const rest = (text: string) => text.replace(/^Kit versions: .*$/m, "");
  return before !== now && rest(before) === rest(now);
}

/** Send SESSION its startup instructions, or the message that already carried this text. */
export function sendStartupMessage(
  ports: Ports,
  crewList: CrewList,
  session: Pick<Session, "conversation" | "harness" | "name">,
  instructions: StartupInstructions,
  reason: MessageReason,
): StartupMessage {
  const { root, stateDir } = workspaceLayout(crewList);
  const directory = resolve(stateDir, "session-instructions");
  const { conversation } = session;
  const sent = sentCopy(stateDir, conversation);
  const path = resolve(directory, `${conversation}-${instructions.hash}.message.md`);
  const text = readFileSync(instructions.path, "utf8");
  const known = existsSync(sent) ? readFileSync(sent, "utf8") : text;
  const changed = known === text ? "" : changes(known, text);
  const isMessage = (file: string) =>
    file.startsWith(`${conversation}-`) && file.endsWith(".message.md");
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
      ? ["These are your startup instructions. They need no reply.", text.trimEnd()]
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
  const hash = createHash("sha256").update(readFileSync(path)).digest("hex");
  const startupMessage = queueStartupMessage(
    ports,
    root,
    session,
    { path, hash },
    sameButVersions(known, text),
  );
  if (
    startupMessage.state !== "unavailable" &&
    (!existsSync(sent) || readFileSync(sent, "utf8") !== text)
  ) {
    writePrivate(sent, text);
  }
  return startupMessage;
}
