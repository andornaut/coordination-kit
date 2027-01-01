import type { SessionIdentity } from "../../core/address.ts";
import { shellWord } from "../../core/cli/command.ts";
import type { Harness } from "../../registry/schema.ts";
import { startCommand } from "../problems.ts";
import type { Session, Tmux } from "../types.ts";
import { grokScreen } from "./grok.ts";

/** The MCP server name of the connector in each Claude frontend. */
export const CHANNEL_SERVER = "coordination-kit";
/** How the line of Claude's prompt starts. */
export const PROMPT = "❯\u00a0";
/** How Claude's question about the development channels of the kit ends, with the first option highlighted. */
const CHANNELS_END =
  `Channels: server:${CHANNEL_SERVER} ❯ 1. I am using this for local development 2. Exit ` +
  "enter to confirm · esc to cancel";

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
 * which `start` confirms; a variant of it is `other-prompt`. A dialog of Claude takes the place of its prompt,
 * so one above the prompt is a quote in the conversation. Submitted messages start with another space.
 */
export function classifyPane(text: string): PaneKind {
  const all = text.split("\n");
  const below = all.slice(all.findLastIndex((line) => line.startsWith(PROMPT)) + 1);
  const lines = below.map((line) => line.trim());
  if (asksQuestion(lines)) {
    return "question";
  }
  // Claude wraps each line to the width of the pane, and a low pane shows only the end.
  if (lines.filter(Boolean).join(" ").endsWith(CHANNELS_END)) {
    return "channels";
  }
  if (lines.some((line) => line.includes("Loading development channels"))) {
    return "other-prompt";
  }
  if (
    /trust (?:this folder|the files|project folder\?)|Do you trust/i.test(below.join("\n")) ||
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

/** The most characters of Vibe's own words in a reason. */
const SAID_LENGTH = 200;

/**
 * Why Vibe says in TEXT that it could not open its conversation, or null. It says so right below its
 * banner, where a conversation has the first message of the user, after `>`.
 */
function vibeFailure(text: string): string | null {
  const [, shown = ""] = /Type \/help for more information\s*\n([\s\S]*)/u.exec(text) ?? [];
  const said = /^\s*Failed to initialize: ([\s\S]*?)(?:\n\s*\n|\n─{4}|$)/u.exec(shown)?.[1];
  const line = said?.replaceAll(/\s+/gu, " ").trim();
  return line === undefined || line.length <= SAID_LENGTH
    ? (line ?? null)
    : `${line.slice(0, SAID_LENGTH)}…`;
}

/** How Vibe shows that its app server ended, with which its turn ended too. */
const VIBE_CLOSED = /^[^\w\n>]*App server closed unexpectedly\. Press Ctrl\+C to exit\.[^\w\n]*$/mu;
/**
 * The title of both forms of Vibe's question whether to trust a folder, which takes the place of its prompt.
 * With a prompt at or below it, the title is a quote.
 */
const VIBE_TRUST = /^[^\w\n>]*Trust (?:this folder|folder or repository)\?[^\w\n]*$(?![\s\S]*^>)/mu;
/** The keys in the last line of Vibe's box with a question or an approval. */
const VIBE_WAITS = /^[^\w\n>]*↑↓\/jk navigate +Enter select +Esc (?:cancel|reject)[^\w\n]*$/mu;

/** Whether the pane TEXT of HARNESS, Grok or Vibe, asks the user whether to trust a folder. */
export const asksTrust = (harness: Harness, text: string): boolean =>
  harness === "grok" ? grokScreen(text).asksTrust : VIBE_TRUST.test(text);

/** Whether the pane TEXT of HARNESS, Grok or Vibe, shows that it waits for the user's answer. */
export const showsQuestion = (harness: Harness, text: string): boolean =>
  harness === "grok" ? grokScreen(text).waits : VIBE_WAITS.test(text);

/** Why the live SESSION of Grok or Vibe, whose pane asks whether to trust its folder, is blocked. */
function trustObstacle(session: SessionIdentity & Pick<Session, "cwd">): string {
  const path = shellWord(session.cwd);
  return (
    `${PROMPT_REASONS.trust}. Ask the user whether to trust ${path}: they answer in the pane, or agree to ` +
    `--trust ${path}. Then run ${startCommand(session)}`
  );
}

/** Why the pane TEXT shows that the live Vibe SESSION cannot work, or null. */
function vibeObstacle(
  text: string,
  session: SessionIdentity & Pick<Session, "connected" | "cwd">,
): string | null {
  const start = startCommand(session);
  const said = vibeFailure(text);
  if (said !== null) {
    return `Vibe did not start: ${said}. Correct that, for example with another --model, then run ${start}`;
  }
  // The text can be a quote while the relay, which started the server, runs.
  if (session.connected !== true && VIBE_CLOSED.test(text)) {
    return `Vibe's app server ended, and its turn with it. Run ${start}`;
  }
  return asksTrust("vibe", text) ? trustObstacle(session) : null;
}

/**
 * SESSION with the prompt that its pane shows added to its reason, when it is blocked. A live
 * Claude session that waits at a dialog is blocked by it, except at a question, which only the user
 * can answer. So is a live Grok session that asks whether to trust
 * its folder, and a live Vibe session that cannot work; see vibeObstacle. See promptReason for STARTING.
 */
export function namePrompt<
  S extends Pick<
    Session,
    "address" | "connected" | "cwd" | "harness" | "pane" | "reason" | "state" | "waitsForAnswer"
  >,
>(tmux: Tmux, session: S, starting = false): S {
  const { harness } = session;
  // The reason of a blocked one says what its pane shows.
  const own = harness === "grok" || harness === "vibe";
  const live = session.state === "live" && (own || harness === "claude");
  if ((session.state !== "blocked" && !live) || !session.pane) {
    return session;
  }
  if (own && !live) {
    return session;
  }
  let kind: PaneKind;
  try {
    const text = tmux(["capture-pane", "-p", "-t", session.pane]);
    if (own) {
      const reason =
        harness === "vibe"
          ? vibeObstacle(text, session)
          : asksTrust(harness, text)
            ? trustObstacle(session)
            : null;
      return reason !== null
        ? { ...session, state: "blocked", reason }
        : showsQuestion(harness, text)
          ? { ...session, waitsForAnswer: true }
          : session;
    }
    kind = classifyPane(text);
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
