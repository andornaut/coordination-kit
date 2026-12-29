// What Pi's editor holds, by the screen of its pane. The editor is the text between two rules as wide as
// the pane, and the pane's cursor is in it, also while Pi hides that. A dialog of Pi replaces the
// editor, and widgets and the status line can have rules of their own.
import { COPY_MODE, readScreen } from "../claude/pane.ts";
import type { Tmux } from "../types.ts";

interface Editor {
  copyMode: boolean;
  /** Whether it holds more than white space, null when the cursor is in no editor. */
  draft: boolean | null;
  text: string;
}

/** Whether the lines of SCREEN between the rules around the row CURSOR have text. */
function holdsText(screen: string, cursor: number, width: number): boolean | null {
  const lines = screen.split("\n");
  // A line of the text itself is narrower than the pane, so it is never such a rule.
  const rule = (line: string) => line.length === width && /^─.*─$/u.test(line);
  const top = lines.findLastIndex((line, row) => row < cursor && rule(line));
  const bottom = lines.findIndex((line, row) => row >= cursor && rule(line));
  if (top < 0 || bottom <= cursor) {
    return null;
  }
  // A rule of an editor that does not show all its lines counts the others.
  const hidden = [lines[top]!, lines[bottom]!].some((line) => /─ [↑↓] \d+ more ─/u.test(line));
  return hidden || lines.slice(top + 1, bottom).some((line) => line.trim() !== "");
}

/** Read the pane PANE of Pi. */
export function viewEditor(tmux: Tmux, pane: string): Editor {
  const { copyMode, cursor, text, width } = readScreen(tmux, pane);
  return { copyMode, draft: holdsText(text, cursor, width), text };
}

/** Why the editor that VIEW shows keeps its session busy, or null for an empty one. */
export const editorObstacle = ({ copyMode, draft }: Editor): string | null =>
  copyMode
    ? COPY_MODE
    : draft === null
      ? "The pane shows no Pi editor, as while a dialog is open"
      : draft
        ? "Pi's editor holds a draft, which this command does not clear, or a dialog is open"
        : null;
