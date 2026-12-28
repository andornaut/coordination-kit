// What the text forms of the commands share. Text a person or an agent wrote, such as a title, a
// body or a reason, prints through `oneLine` or `indented`, so it cannot imitate the output's
// lines.

import { basename } from "node:path";

import type { Io, Rendered } from "./io.ts";

const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/u;

/** `text` with each control character except the tab as `\xNN`. */
function escaped(text: string): string {
  return text.replace(
    /(?!\t)\p{Cc}/gu,
    (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`,
  );
}

/** Written text on one line: each run of white space is one space. */
export function oneLine(text: string): string {
  return escaped(text.replace(/[\s\u0085]+/gu, " ").trim());
}

/** The whole text with each line indented. */
export function indented(text: string): string[] {
  return text
    .replace(/\r?\n$/u, "")
    .split(LINE_BREAK)
    .map((line) => `    ${escaped(line)}`);
}

/**
 * One problem or warning, the same line on stdout and stderr: `error: SUBJECT: MESSAGE (CODE)`.
 * SUBJECT is the most specific thing to fix: a file, else the session, role or project.
 */
export function problemLine(
  kind: "error" | "warning",
  subject: string,
  message: string,
  code?: string,
): string {
  return `${kind}: ${oneLine(subject)}: ${oneLine(message)}${code === undefined ? "" : ` (${code})`}`;
}

/** The subject of a problem in a file of a project: `PROJECT:PATH` or `PROJECT:PATH:LINE`. */
export function fileSubject(project: string, path: string, line?: number): string {
  return `${project}:${path}${line === undefined ? "" : `:${line}`}`;
}

/** The closing line of a check: `2 problems, 1 warning` or `No problems`, then what was checked. */
export function problemCount(problems: number, warnings: number, checked = ""): string {
  const counts = [
    ...(problems === 0 ? [] : [counted(problems, "problem")]),
    ...(warnings === 0 ? [] : [counted(warnings, "warning")]),
  ];
  return `${counts.join(", ") || "No problems"}${checked === "" ? "" : ` in ${checked}`}`;
}

/** `lines` as the output of a command; no lines print nothing. */
export function textOf(lines: readonly string[]): string {
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

/**
 * The text of a command that acts: `done` for stdout, and for stderr `causes`, the lines that say
 * why it did not do all that was asked.
 */
export function withCauses(done: readonly string[], causes: readonly string[]): Rendered {
  return { err: textOf(causes), out: textOf(done) };
}

/** `1 message`, `2 messages` or `No messages`. */
export function counted(count: number, noun: string): string {
  return `${count === 0 ? "No" : count} ${noun}${count === 1 ? "" : "s"}`;
}

/** The workspace of a command as its text names it, by its folder on one line; "" below a line that names it. */
export const workspaceName = ({ headed, workspace }: Pick<Io, "headed" | "workspace">): string =>
  headed === true || workspace === undefined ? "" : oneLine(basename(workspace) || workspace);

/** The first line of a text: `title`, and the workspace or the parts of it that it is about. */
export const titled = (title: string, about: string, word: "in" | "of" = "in"): string =>
  about === "" ? title : `${title} ${word} ${about}`;

/** The closing line that names the next command, if there is one. */
export function nextLine(next: string | null): string[] {
  return next === null ? [] : [`Next: ${next}`];
}
