// The screen of a pane, with what plain text does not show: the styles, the cursor and the copy mode.
import type { Tmux } from "../types.ts";

export const COPY_MODE = "The pane is in copy mode";

/** One captured character with the attributes that tell a draft from the harness's own text. */
export interface Cell {
  char: string;
  dim: boolean;
  inverse: boolean;
}
type Style = Pick<Cell, "dim" | "inverse">;

/** STYLE after the SGR parameters CODES. */
function applyStyle(style: Style, codes: string): Style {
  const next = { ...style };
  const values = codes.split(";");
  for (let index = 0; index < values.length; index++) {
    const value = values[index]!;
    if (["38", "48", "58"].includes(value)) {
      // An extended colour takes the next two or four parameters.
      index += values[index + 1] === "2" ? 4 : 2;
    } else if (value === "" || value === "0") {
      next.dim = false;
      next.inverse = false;
    } else if (value === "2" || value === "22") {
      next.dim = value === "2";
    } else if (value === "7" || value === "27") {
      next.inverse = value === "7";
    }
  }
  return next;
}

/** The lines of `capture-pane -e -p` output. A style lasts across lines until it is reset. */
export function styledLines(text: string): Cell[][] {
  const lines: Cell[][] = [[]];
  let style: Style = { dim: false, inverse: false };
  const token =
    // eslint-disable-next-line no-control-regex
    /\x1b\[([\d;:]*)m|\x1b\[[\d;:?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|[\x0e\x0f\r]|([^])/gu;
  for (const [, codes, char] of text.matchAll(token)) {
    if (codes !== undefined) {
      style = applyStyle(style, codes);
    } else if (char === "\n") {
      lines.push([]);
    } else if (char !== undefined) {
      lines.at(-1)!.push({ char, ...style });
    }
  }
  return lines;
}

export const plain = (cells: Cell[]): string => cells.map(({ char }) => char).join("");

/**
 * The screen of PANE, captured with OPTIONS, the row of its cursor, its width, and whether it is in copy
 * mode.
 */
export function readScreen(tmux: Tmux, pane: string, ...options: string[]) {
  const facts = ["display-message", "-p", "-t", pane, "#{pane_in_mode} #{cursor_y} #{pane_width}"];
  const capture = ["capture-pane", ...options, "-p", "-t", pane];
  const [first = "", ...screen] = tmux([...facts, ";", ...capture]).split("\n");
  const [mode, cursor, width] = first.split(" ").map(Number);
  return { copyMode: mode !== 0, cursor: cursor!, text: screen.join("\n"), width: width! };
}
