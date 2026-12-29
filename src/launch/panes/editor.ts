// What the editor of Codex or Pi holds, by the screen of its pane. The editor is the text between two rules
// as wide as the pane, and the pane's cursor is in it, also while Pi hides that. A dialog replaces the
// editor, and Pi's widgets and status line can have rules of their own.
import type { Tmux } from "../types.ts";
import { type Cell, COPY_MODE, plain, readScreen, styledLines } from "./screen.ts";

type EditorHarness = "codex" | "pi";

interface Editor {
  copyMode: boolean;
  /** Whether it holds more than white space, null when the cursor is in no editor. */
  draft: boolean | null;
  text: string;
}

/** How the first line of Codex's editor starts. Its shell mode has `!` instead, which is typed. */
const CODEX_PROMPT = "› ";

/** Whether the ROWS of Codex's editor have text other than its own, which is dim. */
function codexDraft(rows: Cell[][]): boolean {
  const [first = [], ...rest] = rows;
  const typed = plain(first).startsWith(CODEX_PROMPT.trim())
    ? first.slice(CODEX_PROMPT.length)
    : first;
  // A dim arrow at the end of a row stands for the lines that the editor does not show.
  const hidden = rows.some((row) => /[↑↓]\s*$/u.test(plain(row)));
  return hidden || [typed, ...rest].flat().some(({ char, dim }) => !dim && /\S/u.test(char));
}

/** Whether the editor of HARNESS on the screen LINES, around the row CURSOR, has text. */
function holdsText(
  harness: EditorHarness,
  cells: Cell[][],
  cursor: number,
  width: number,
): boolean | null {
  const lines = cells.map(plain);
  // A line of the text itself is narrower than the pane, so it is never such a rule.
  const rule = (line: string) => line.length === width && /^─.*─$/u.test(line);
  const top = lines.findLastIndex((line, row) => row < cursor && rule(line));
  const bottom = lines.findIndex((line, row) => row >= cursor && rule(line));
  if (top < 0 || bottom <= cursor) {
    return null;
  }
  if (harness === "codex") {
    return codexDraft(cells.slice(top + 1, bottom));
  }
  // A rule of an editor that does not show all its lines counts the others.
  const hidden = [lines[top]!, lines[bottom]!].some((line) => /─ [↑↓] \d+ more ─/u.test(line));
  return hidden || lines.slice(top + 1, bottom).some((line) => line.trim() !== "");
}

/** Read the pane PANE of HARNESS. */
export function viewEditor(tmux: Tmux, harness: EditorHarness, pane: string): Editor {
  const { copyMode, cursor, text, width } = readScreen(tmux, pane, "-e");
  const cells = styledLines(text);
  return {
    copyMode,
    draft: holdsText(harness, cells, cursor, width),
    text: cells.map(plain).join("\n"),
  };
}

/** Why the editor of HARNESS that VIEW shows keeps its session busy, or null for an empty one. */
export function editorObstacle({ copyMode, draft }: Editor, harness: EditorHarness): string | null {
  const name = { codex: "Codex", pi: "Pi" }[harness];
  if (copyMode) {
    return COPY_MODE;
  }
  if (draft === null) {
    return `The pane shows no ${name} editor, as while a dialog is open`;
  }
  // Some dialogs of Pi are between its rules too.
  const dialog = harness === "pi" ? ", or a dialog is open" : "";
  return draft
    ? `${name}'s editor holds a draft, which this command does not clear${dialog}`
    : null;
}
