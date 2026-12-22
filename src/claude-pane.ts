// Drive one live Claude session through its tmux pane. Every step waits for an exact screen state,
// and keys go only to the verified process.
import { errorMessage } from "./coordination-cli.ts";
import { classifyPane, type PaneKind } from "./frontend-stop.ts";
import type { Session, Sleep, Tmux } from "./types.ts";

export const PROMPT_REASONS: Partial<Record<PaneKind, string>> = {
  trust: "Directory-trust prompt is waiting for the user",
  "other-prompt": "An unrecognized prompt is waiting for the user",
};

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
const PROMPT = "❯\u00a0";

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

export interface PaneView {
  lines: string[];
  /** Why keys must not go to the pane, else null. It never quotes the pane. */
  obstacle: string | null;
  /** See typedText. */
  typed: string | null;
}

/** Whether LINES show that Claude registered Remote Control. A conversation can quote the message. */
export const showsRegistration = (lines: string[]): boolean =>
  lines.some((line) => /^\s*(?:[^\s\w/"'`]\s+)?\/remote-control is active\b/.test(line));

/** Read a Claude pane. CHANNEL is the wake channel's server name; see classifyPane. */
export function viewPane(tmux: Tmux, pane: string, channel: string): PaneView {
  const mode = tmux(["display-message", "-p", "-t", pane, "#{pane_in_mode}"]);
  const cells = styledLines(tmux(["capture-pane", "-e", "-p", "-t", pane]));
  const lines = cells.map(plain);
  const kind = classifyPane(lines.join("\n"), channel);
  const typed = typedText(cells);
  let obstacle: string | null = null;
  if (mode !== "0") {
    obstacle = "The pane is in copy mode";
  } else if (kind !== "none") {
    obstacle = PROMPT_REASONS[kind] ?? "The development-channels prompt is waiting";
  } else if (typed === null) {
    obstacle = "The pane shows no Claude prompt";
  }
  return { lines, obstacle, typed };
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
export const TYPED_TIMEOUT_MS = 10000;

/** One session's pane. OBSERVE plans the role's session again from tmux and the process table. */
export class ClaudePane {
  readonly #ports: PanePorts;
  readonly #pane: string;
  readonly #channel: string;
  readonly #observe: () => Session | undefined;
  #pid: number | undefined;
  /** The last observation, for reports. */
  session: Session | undefined;

  constructor(ports: PanePorts, pane: string, channel: string, observe: () => Session | undefined) {
    this.#ports = ports;
    this.#pane = pane;
    this.#channel = channel;
    this.#observe = observe;
  }

  /**
   * The directory of the verified session: its checkout or its launch directory. Null when the
   * identity is not verified. Throws when the frontend ended or another process replaced it.
   */
  directory(): string | null {
    this.session = this.#observe();
    const { session } = this;
    if (session?.state === "dead" || session?.state === "missing") {
      throw new FrontendExited("Frontend exited");
    }
    const directory =
      session?.state === "live"
        ? session.cwd
        : session?.problemCode === "checkout-not-reached"
          ? session.launchCwd
          : undefined;
    if (directory === undefined || session?.pane !== this.#pane) {
      return null;
    }
    this.#pid ??= session.frontendPid;
    if (session.frontendPid !== this.#pid) {
      throw new StepFailed("Another process replaced the frontend");
    }
    return directory;
  }

  view(): PaneView {
    return viewPane(this.#ports.tmux, this.#pane, this.#channel);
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

  /** Send KEYS only while Claude runs in the foreground outside copy mode. Whether they were sent. */
  #send(keys: string): boolean {
    return (
      this.#ports.tmux([
        "if-shell",
        "-F",
        "-t",
        this.#pane,
        "#{&&:#{==:#{pane_current_command},claude},#{==:#{pane_in_mode},0}}",
        `send-keys -t ${this.#pane} ${keys} ; display-message -p sent`,
      ]) === "sent"
    );
  }

  /**
   * Submit COMMAND at an empty prompt, waiting up to READY-MS for one. It is typed once, and Enter
   * is sent once, only when the prompt holds exactly COMMAND. Returns false without typing when
   * NEEDLESS says that the command has nothing left to do.
   */
  async submit(
    command: string,
    readyMs: number,
    needless: () => boolean = () => false,
  ): Promise<boolean> {
    // tmux parses the text between double quotes.
    if (!/^[A-Za-z0-9 ./_+-]+$/.test(command)) {
      throw new StepFailed("The command has characters that Workspace Kit does not type");
    }
    let obstacle = "The session could not be verified";
    const look = (): PaneView | null => {
      if (this.directory() === null) {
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
      obstacle = view.obstacle ?? "";
      return obstacle ? null : view;
    };
    const typed = await this.until(readyMs, () => {
      const view = look();
      if (needless()) {
        return "needless";
      }
      if (!view) {
        return null;
      }
      if (view.typed) {
        obstacle = "The prompt holds a draft, which Workspace Kit does not clear";
        return null;
      }
      obstacle = "tmux did not accept the keys";
      return this.#send(`-l "${command}"`) ? "typed" : null;
    });
    if (typed === "needless") {
      return false;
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
    return true;
  }
}
