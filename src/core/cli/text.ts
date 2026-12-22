// What the text forms of the commands share. Text a person or an agent wrote, such as a title, a
// body or a reason, prints through `oneLine` or `indented`, so it cannot imitate the output's lines.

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

/** `lines` as the output of a command. */
export function textOf(lines: readonly string[]): string {
  return `${lines.join("\n")}\n`;
}

/** `1 message`, `2 messages` or `No messages`. */
export function counted(count: number, noun: string): string {
  return `${count === 0 ? "No" : count} ${noun}${count === 1 ? "" : "s"}`;
}

/** The closing line that names the next command, if there is one. */
export function nextLine(next: string | null): string[] {
  return next === null ? [] : [`Next: ${next}`];
}
