import type { SessionIdentity } from "../../core/address.ts";
import { startCommand } from "../problems.ts";
import type { Session, Tmux } from "../types.ts";

/** The MCP server name of the connector in each Claude frontend. */
export const CHANNEL_SERVER = "coordination-kit";
/** How the line of Claude's prompt starts. */
export const PROMPT = "❯\u00a0";
const OPTION = "1. I am using this for local development";

/** Claude's question whether to trust a directory, as Claude 2.1.358 shows it. */
interface TrustDialog {
  title: string;
  /** What each line of a wrapped path starts with. */
  bar: string;
  /** The text without and, where Claude says so, with the line that the directory adds skills. */
  bodies: string[];
  no: string;
  yes: string;
}
const LAUNCH_DIALOG: TrustDialog = {
  title: "Trust this folder?",
  bar: "│ ",
  bodies: ["Files here can run code without asking. Learn more"],
  no: "No, exit",
  yes: "Yes, I trust this folder",
};
/** The question after a `/cd`. */
const MOVE_DIALOG: TrustDialog = {
  title: "Moving to a new directory:",
  bar: "",
  bodies: ["", "⚠ This directory adds skills or plugins "].map(
    (skills) =>
      "This session hasn't worked here before. Is this a directory you created or one you trust? " +
      `Claude Code'll be able to read, edit, and execute files here. ${skills}` +
      "Files here can run code and change settings without asking. Learn more",
  ),
  no: "No, stay put",
  yes: "Yes, move here",
};

type PaneKind = "archived" | "channels" | "other-prompt" | "question" | "trust" | "none";

export const PROMPT_REASONS: Record<Exclude<PaneKind, "none">, string> = {
  archived: "The conversation is archived, and Codex asks the user whether to unarchive it",
  channels: "The development-channels prompt is waiting for the user",
  question: "A question is waiting for the user's answer",
  trust: "Directory-trust prompt is waiting for the user",
  "other-prompt": "An unrecognized prompt is waiting for the user",
};

/**
 * Why SESSION waits at the prompt KIND, with the command that goes on. `start` answers the
 * trust and channels prompts itself, unless it is STARTING, the command that could not.
 */
export function promptReason(
  kind: Exclude<PaneKind, "none">,
  session: SessionIdentity,
  starting = false,
): string {
  if (kind === "question") {
    return PROMPT_REASONS.question;
  }
  const answers = !starting && (kind === "trust" || kind === "channels");
  const next = answers ? "Run" : "Answer it in the pane, then run";
  return `${PROMPT_REASONS[kind]}. ${next} ${startCommand(session)}`;
}

/** FIRST, if any, and LAST, which names the command that starts SESSION, for both. */
export const joinReasons = (
  session: SessionIdentity,
  first: string | undefined,
  last: string,
): string => (first ? `${first.replace(`. Run ${startCommand(session)}`, "")}. ${last}` : last);

/** REASON, which kept a start from finishing SESSION, with the command that goes on. */
export function unfinishedReason(reason: string, session: SessionIdentity): string {
  const command = startCommand(session);
  if (reason.endsWith(command)) {
    return reason;
  }
  const waits = Object.values(PROMPT_REASONS).includes(reason);
  return `${reason}. ${waits ? "Answer it in the pane, then run" : "Run"} ${command}`;
}

const RULE = /^─{8,}/;

/**
 * Whether LINES end with the dialog in which Claude 2.1.356 asks the user a question: a header such
 * as `Ask · Colour` or `Ask  Fruits   Size   Submit` under a rule, and the keys as the last line.
 * Permission and trust dialogs have no such header.
 */
function asksQuestion(lines: string[]): boolean {
  const shown = lines.filter(Boolean);
  const keys = shown.findLast((line) => !RULE.test(line)) ?? "";
  return (
    /^↑\/↓ to navigate · .*esc to cancel$/.test(keys) &&
    shown.some(
      (line, index) => /^Ask(?: · | {2,})\S/.test(line) && RULE.test(shown[index - 1] ?? ""),
    )
  );
}

/**
 * What the captured TEXT of a pane shows. Only the exact development-channels dialog is `channels`,
 * which `start` confirms; a variant of it is `other-prompt`.
 */
export function classifyPane(text: string): PaneKind {
  const lines = text.split("\n").map((line) => line.trim());
  if (asksQuestion(lines)) {
    return "question";
  }
  if (lines.some((line) => line.includes("Loading development channels"))) {
    const highlighted = lines.some((line) => line === `❯ ${OPTION}`);
    const channels = lines.filter((line) => line.startsWith("Channels:"));
    const exactChannel =
      channels.length === 1 && channels[0] === `Channels: server:${CHANNEL_SERVER}`;
    const pointers = lines.filter((line) => line.includes("❯")).length;
    const draft = lines.some((line) => /^[│|]?\s*>\s*\S/.test(line));
    return highlighted && exactChannel && pointers === 1 && !draft ? "channels" : "other-prompt";
  }
  if (
    /trust (?:this folder|the files|project folder\?)|Do you trust/i.test(text) ||
    (lines.includes(MOVE_DIALOG.title) && lines.some((line) => line.endsWith(MOVE_DIALOG.no)))
  ) {
    return "trust";
  }
  // Codex 0.179.0 asks with the first line when it resumes an archived conversation, and shows the
  // second when a conversation is archived while open.
  if (
    lines.includes("This conversation is archived") ||
    lines.some((line) => line.startsWith("This thread was archived"))
  ) {
    return "archived";
  }
  if (lines.some((line) => /^❯\s*\d+\.\s/.test(line))) {
    return "other-prompt";
  }
  return "none";
}

/** The fewest characters that a path cut in its middle has to show on each side. */
const CUT_SHOWN = 12;

/** Whether LINE is DIRECTORY, cut as in `/srv/work/pro… [+31 chars] …/a-long-name`, by its exact length. */
function isCutPath(line: string, directory: string): boolean {
  const [, head = "", hidden, tail = ""] = /^(.+)… \[\+(\d+) chars\] …(.+)$/u.exec(line) ?? [];
  return (
    Math.min(head.length, tail.length) >= CUT_SHOWN &&
    head.length + Number(hidden) + tail.length === directory.length &&
    directory.startsWith(head) &&
    directory.endsWith(tail)
  );
}

/**
 * The LINES after the path DIRECTORY that they start with, or null when they start with another. A path that is
 * wider than the pane is wrapped in full, each line after BAR. In a pane with too few lines for that,
 * Claude cuts the path of the launch dialog in its middle.
 */
function afterPath(lines: string[], directory: string, bar: string): string[] | null {
  const [first = ""] = lines;
  if (first === directory || (bar !== "" && isCutPath(first, directory))) {
    return lines.slice(1);
  }
  let left = directory;
  for (const [index, line] of lines.entries()) {
    const part = line.startsWith(bar) ? line.slice(bar.length).trim() : "";
    if (part === "" || !left.startsWith(part)) {
      return null;
    }
    // The space at which a line wraps does not show.
    left = left.slice(part.length).trimStart();
    if (left === "") {
      return lines.slice(index + 1);
    }
  }
  return null;
}

/**
 * The option that Claude's trust dialog for exactly DIRECTORY highlights, or null when TEXT does
 * not end with that dialog. A dialog that also lists what the directory's settings run, or that
 * trusts more, differs. So does one whose path differs in anything that it shows.
 */
export function trustSelection(text: string, directory: string): "no" | "yes" | null {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  for (const { bar, bodies, no, title, yes } of [LAUNCH_DIALOG, MOVE_DIALOG]) {
    const start = lines.lastIndexOf(title);
    const rest = start < 0 ? null : afterPath(lines.slice(start + 1), directory, bar);
    if (rest !== null) {
      // Claude wraps the body to the width of the pane.
      const shown = rest.join(" ");
      const footer = "enter to confirm · esc to cancel";
      if (bodies.some((body) => shown === `${body} ❯ ${no} ${yes} ${footer}`)) {
        return "no";
      }
      if (bodies.some((body) => shown === `${body} ${no} ❯ ${yes} ${footer}`)) {
        return "yes";
      }
    }
  }
  return null;
}

/**
 * Whether TEXT shows a dialog in place of Claude's prompt. A conversation above the prompt can
 * quote one.
 */
export const showsDialog = (text: string): boolean =>
  classifyPane(text) !== "none" && !text.split("\n").some((line) => line.startsWith(PROMPT));

/**
 * SESSION with the prompt that its pane shows added to its reason, when it is blocked. A live
 * Claude session that waits at a dialog is blocked by it, except at a question, which only the user
 * can answer. See promptReason for STARTING.
 */
export function namePrompt<
  S extends Pick<Session, "address" | "harness" | "pane" | "reason" | "state" | "waitsForAnswer">,
>(tmux: Tmux, session: S, starting = false): S {
  const live = session.state === "live" && session.harness === "claude";
  if ((session.state !== "blocked" && !live) || !session.pane) {
    return session;
  }
  let kind: PaneKind;
  try {
    const text = tmux(["capture-pane", "-p", "-t", session.pane]);
    kind = live && !showsDialog(text) ? "none" : classifyPane(text);
  } catch {
    return session;
  }
  if (live && kind === "question") {
    return { ...session, waitsForAnswer: true };
  }
  if (kind === "none") {
    return session;
  }
  const reason = promptReason(kind, session, starting);
  return {
    ...session,
    state: "blocked",
    reason: joinReasons(session, session.reason, reason),
  };
}
