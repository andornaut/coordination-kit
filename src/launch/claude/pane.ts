// Drive one live Claude session through its tmux pane. Every step waits for an exact screen state,
// and keys go only to the verified process.
import type { SessionIdentity } from "../../core/address.ts";
import { errorMessage } from "../../core/errors.ts";
import {
  classifyPane,
  PROMPT,
  PROMPT_REASONS,
  promptReason,
  trustSelection,
} from "../panes/prompt.ts";
import { sendKeys } from "../panes/tmux.ts";
import { isStopped } from "../sessions/plan.ts";
import type { Trust } from "../sessions/trust.ts";
import type { Session, Sleep, Tmux } from "../types.ts";

/** One captured character with the attributes that tell a draft from Claude's own text. */
interface Cell {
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
function styledLines(text: string): Cell[][] {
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

const plain = (cells: Cell[]): string => cells.map(({ char }) => char).join("");
const compact = (text: string): string => text.replaceAll(/\s/g, "");

/**
 * What is typed at Claude's prompt, without white space, which wrapping changes. It is null when no
 * prompt shows, and empty for an empty prompt or a dim suggestion.
 */
function typedText(lines: Cell[][]): string | null {
  const start = lines.findLastIndex((line) => plain(line).startsWith(PROMPT));
  if (start < 0) {
    return null;
  }
  // A prompt of several lines ends at the rule below it.
  const rule = lines.findIndex((line, index) => index > start && /^\s*─{3,}/.test(plain(line)));
  const cells = [
    ...lines[start]!.slice(PROMPT.length),
    ...lines.slice(start + 1, rule < 0 ? start + 1 : rule).flat(),
  ].filter(({ char }) => /\S/.test(char));
  // The cursor shows the first character of a suggestion inverse instead of dim.
  const suggestion =
    cells.length > 1 && cells[0]!.inverse && cells.slice(1).every(({ dim }) => dim);
  return suggestion ? "" : plain(cells.filter(({ dim }) => !dim));
}

interface PaneView {
  lines: string[];
  /** Why keys must not go to the pane, else null. It never quotes the pane. */
  obstacle: string | null;
  /** See typedText. */
  typed: string | null;
  /** Claude is working on a turn. */
  busy: boolean;
}

const promptIndex = (lines: string[]): number =>
  lines.findLastIndex((line) => line.startsWith(PROMPT));

/** Whether the footer below the prompt, or the status just above it, says that a turn runs. */
function showsTurn(lines: string[]): boolean {
  const prompt = promptIndex(lines);
  return lines
    .slice(Math.max(0, prompt - 6))
    .some((line, index) => index !== Math.min(prompt, 6) && /\besc to interrupt\b/.test(line));
}

export const COPY_MODE = "The pane is in copy mode";
const DRAFT = "The prompt holds a draft, which this command does not clear";

/** Why VIEW does not show an idle session with an empty prompt, or null when it does. */
export const idleObstacle = (view: PaneView): string | null =>
  view.obstacle ?? (view.busy ? "The session is busy" : view.typed ? DRAFT : null);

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

/** Read a Claude pane. */
export function viewPane(tmux: Tmux, pane: string): PaneView {
  const { copyMode, text } = readScreen(tmux, pane, "-e");
  const cells = styledLines(text);
  const lines = cells.map(plain);
  const kind = classifyPane(lines.join("\n"));
  const typed = typedText(cells);
  let obstacle: string | null = null;
  if (copyMode) {
    obstacle = COPY_MODE;
  } else if (kind !== "none") {
    obstacle = PROMPT_REASONS[kind];
  } else if (typed === null) {
    obstacle = "The pane shows no Claude prompt";
  }
  return { lines, obstacle, typed, busy: showsTurn(lines) };
}

/** A step that did not reach its expected screen state. The message says why. */
export class StepFailed extends Error {}

/** The session's frontend ended. */
export class FrontendExited extends Error {}

export interface PanePorts {
  tmux: Tmux;
  now: () => number;
  sleep: Sleep;
}

const POLL_MS = 500;
/** How long typed text may take to show in the prompt. */
const TYPED_TIMEOUT_MS = 10000;
/** The most keys that one trust dialog gets, and how long each may take to show its effect. */
const TRUST_KEYS = 6;
const TRUST_KEY_TIMEOUT_MS = 10000;

/** One session's pane. OBSERVE plans the session again from tmux and the process table. */
export class ClaudePane {
  readonly #ports: PanePorts;
  readonly #session: SessionIdentity;
  readonly #pane: string;
  readonly #observe: () => Session | undefined;
  #pid: number | undefined;
  /** Whether any key was sent. */
  touched = false;
  /** The last observation, for reports. */
  session: Session | undefined;

  constructor(
    ports: PanePorts,
    session: SessionIdentity,
    pane: string,
    observe: () => Session | undefined,
  ) {
    this.#ports = ports;
    this.#session = session;
    this.#pane = pane;
    this.#observe = observe;
  }

  /**
   * The directory of the verified session: its working directory, its launch directory or the group
   * directory. Null when the identity is not verified. Throws when the frontend ended or another
   * process replaced it.
   */
  directory(): string | null {
    this.session = this.#observe();
    const { session } = this;
    if (session && isStopped(session)) {
      throw new FrontendExited("The session ended");
    }
    const directory = session?.frontendCwd;
    if (directory === undefined || session?.pane !== this.#pane) {
      return null;
    }
    this.#pid ??= session.frontendPid;
    if (session.frontendPid !== this.#pid) {
      throw new StepFailed("Another process replaced the session's own");
    }
    return directory;
  }

  view(): PaneView {
    return viewPane(this.#ports.tmux, this.#pane);
  }

  /** Probe until PROBE returns a value or TIMEOUT-MS passes, which gives null. */
  async until<T>(timeoutMs: number, probe: () => T | null | undefined): Promise<T | null> {
    const deadline = this.#ports.now() + timeoutMs;
    for (;;) {
      const value = probe();
      if (value !== null && value !== undefined) {
        return value;
      }
      if (this.#ports.now() >= deadline) {
        return null;
      }
      // eslint-disable-next-line no-await-in-loop
      await this.#ports.sleep(POLL_MS);
    }
  }

  /** The pane's text with its scrollback. */
  history(): string[] {
    const { tmux } = this.#ports;
    return tmux(["capture-pane", "-p", "-J", "-S", "-", "-t", this.#pane]).split("\n");
  }

  /** How many lines of the pane and its scrollback match PATTERN. */
  count(pattern: RegExp): number {
    return this.history().filter((line) => pattern.test(line)).length;
  }

  /** Wait until more than BEFORE lines match PATTERN, which is Claude's confirmation of WHAT. */
  async expectMore(
    pattern: RegExp,
    before: number,
    timeoutMs: number,
    what: string,
  ): Promise<void> {
    if (!(await this.until(timeoutMs, () => (this.count(pattern) > before ? true : null)))) {
      throw new StepFailed(`Claude did not confirm ${what}`);
    }
  }

  /** The selected item of the open menu that contains ITEM, or null when that menu is not open. */
  menuSelection(item: string): string | null {
    const lines = this.view().lines;
    // A conversation can quote the menu, but only above the prompt.
    const menu = lines
      .slice(promptIndex(lines) + 1)
      .map((line) => line.replaceAll(/^[\s│|]+|[\s│|]+$/g, ""));
    const at = menu.findIndex((line) => line.replace(/^❯ +/, "") === item);
    if (at < 0) {
      return null;
    }
    // Claude can echo the command that opened the menu just above it.
    const start = menu.findLastIndex((line, index) => index < at && line === "") + 1;
    const end = menu.findIndex((line, index) => index > at && line === "");
    const selected = menu
      .slice(start, end < 0 ? menu.length : end)
      .map((line) => /^❯ +([^\s/].*)$/.exec(line)?.[1])
      .filter((line) => line !== undefined);
    return selected.length === 1 ? selected[0]! : null;
  }

  /** Send KEY to the open menu that contains ITEM while SELECTED is selected. */
  menuKey(item: string, selected: string, key: "Up" | "Enter"): void {
    if (this.directory() === null || this.menuSelection(item) !== selected || !this.#send(key)) {
      throw new StepFailed("The Remote Control menu changed");
    }
  }

  /** Close the menu that contains ITEM if it is open. */
  closeMenu(item: string): void {
    if (this.directory() !== null && this.menuSelection(item) !== null) {
      this.#send("Escape");
    }
  }

  /** The option that a trust dialog for exactly DIRECTORY highlights; see trustSelection. */
  trustSelection(directory: string): "no" | "yes" | null {
    const text = this.#ports.tmux(["capture-pane", "-p", "-J", "-t", this.#pane]);
    return trustSelection(text, directory);
  }

  /**
   * Accept the trust dialog for exactly DIRECTORY, when the user agrees, and wait until it is gone.
   * Its first option declines, so Enter is sent only once the pane shows the other one highlighted.
   */
  async answerTrust(trust: Trust, directory: string): Promise<void> {
    if (this.trustSelection(directory) === null) {
      throw new StepFailed(promptReason("trust", this.#session, true));
    }
    if (!(await trust.allows(directory))) {
      throw trust.refusal(directory);
    }
    // Claude draws the dialog again, and can lose a key, when another session saves its trust. A
    // key that shows no effect may only be slow, and its repeat would reach the next dialog.
    for (let keys = 0; keys < TRUST_KEYS; keys++) {
      const selected = this.trustSelection(directory);
      if (selected === null) {
        return;
      }
      if (this.directory() === null || !this.#send(selected === "yes" ? "Enter" : "Down")) {
        break;
      }
      // eslint-disable-next-line no-await-in-loop
      await this.until(TRUST_KEY_TIMEOUT_MS, () =>
        this.trustSelection(directory) === selected ? null : true,
      );
    }
    throw new StepFailed("The directory-trust prompt was not answered");
  }

  /** See sendKeys. */
  #send(keys: string): boolean {
    const sent = sendKeys(this.#ports.tmux, this.#pane, "claude", keys);
    this.touched ||= sent;
    return sent;
  }

  /**
   * Submit COMMAND at an empty prompt, waiting up to READY-MS for one. It is typed once, and Enter
   * is sent once, only when the prompt holds exactly COMMAND. With IDLE, a session that is busy is
   * not ready. Nothing is typed when the session is in the directory UNLESS-IN.
   */
  async submit(
    command: string,
    readyMs: number,
    { idle, unlessIn }: { idle: boolean; unlessIn?: string },
  ): Promise<void> {
    // tmux parses the text between double quotes.
    if (!/^[A-Za-z0-9 ./_+-]+$/.test(command)) {
      throw new StepFailed("The command has characters that this command does not type");
    }
    let obstacle = "The session could not be verified";
    let directory: string | null = null;
    const look = (): PaneView | null => {
      directory = this.directory();
      if (directory === null) {
        obstacle = "The session could not be verified";
        return null;
      }
      let view: PaneView;
      try {
        view = this.view();
      } catch (error) {
        obstacle = `The pane cannot be read: ${errorMessage(error)}`;
        return null;
      }
      obstacle = view.obstacle ?? (idle && view.busy ? "The session is busy" : "");
      return obstacle ? null : view;
    };
    const typed = await this.until(readyMs, () => {
      const view = look();
      if (directory !== null && directory === unlessIn) {
        return "needless";
      }
      if (!view) {
        return null;
      }
      // A command that was interrupted before its Enter left exactly this text.
      if (view.typed === compact(command)) {
        return "typed";
      }
      if (view.typed) {
        obstacle = DRAFT;
        return null;
      }
      obstacle = "tmux did not accept the keys";
      return this.#send(`-l "${command}"`) ? "typed" : null;
    });
    if (typed === "needless") {
      return;
    }
    if (!typed) {
      throw new StepFailed(obstacle);
    }
    // Claude needs a moment to show typed text before Enter submits it.
    await this.#ports.sleep(POLL_MS);
    const submitted = await this.until(TYPED_TIMEOUT_MS, () => {
      const view = look();
      if (view && view.typed !== compact(command)) {
        obstacle = `The prompt does not hold exactly \`${command}\`, so it was not submitted`;
        return null;
      }
      return view && this.#send("Enter") ? true : null;
    });
    if (!submitted) {
      throw new StepFailed(obstacle);
    }
  }
}
