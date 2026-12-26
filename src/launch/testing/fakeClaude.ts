// A scripted Claude session in a tmux pane: its screen, its Remote Control menu and the commands
// that Workspace Kit types.
import type { Pane, ProcessInfo } from "../types.ts";

/** Claude 2.1.356 as it asks the user a question. */
export const QUESTION_DIALOG = [
  "────────────────────────────────────────",
  "  Ask · Colour",
  "",
  "  Pick a colour?",
  "",
  "  ❯ 1. Red",
  "       The colour red",
  "    2. Blue",
  "    3. Type something else",
  "",
  "  ↑/↓ to navigate · enter to select · esc to cancel",
  "────────────────────────────────── ada ─",
].join("\n");

/** Claude as it asks whether to load the development channels. */
export const CHANNELS_DIALOG = [
  " WARNING: Loading development channels",
  "",
  " --dangerously-load-development-channels is for local channel development only.",
  "",
  " Channels: server:coordination-kit",
  "",
  " ❯ 1. I am using this for local development",
  "   2. Exit",
  "",
  " Enter to confirm · Esc to cancel",
].join("\n");

let registrations = 0;

export class FakeClaude {
  readonly process: ProcessInfo;
  readonly pane: Pane;
  running = true;
  lines: string[] = ["Welcome back"];
  /** The start of the visible screen in lines. */
  top = 0;
  /** What the prompt holds, in capture-pane form. */
  prompt = "";
  footer = "  ? for shortcuts";
  copyMode = false;
  /** Shown instead of the prompt. */
  dialog: string | null = null;
  menu: number | null = null;
  readonly items = ["Disconnect this session", "Show QR code", "Continue"];
  /** The live registration, and the directory that each one was created in. */
  registration: string | null = null;
  readonly createdIn: Record<string, string> = {};
  /** The commands submitted and the menu keys pressed. */
  readonly submitted: string[] = [];
  /** Commands and keys without an effect. */
  readonly ignored = new Set<string>();
  /** Runs after each command. */
  after: (command: string) => void = () => {};

  constructor(pane: Pane, process: ProcessInfo) {
    this.pane = pane;
    this.process = process;
  }

  register(id = `session_01Fake${++registrations}`): void {
    this.registration = id;
    this.createdIn[id] ??= String(this.process.cwd);
    this.lines.push(
      `  /remote-control is active · Continue here, on your phone, or at https://claude.ai/code/${id}`,
      "",
    );
  }

  /** The tmux calls that read or type in the pane. */
  tmux(args: string[]): string {
    if (args[0] === "display-message") {
      return `${this.copyMode ? "1" : "0"}\n${this.screen(false)}`;
    }
    if (args[0] === "capture-pane") {
      return this.screen(args.includes("-S"));
    }
    if (args[0] === "if-shell") {
      const command = args.at(-1)!;
      const text = / -l "(.*)" ;/.exec(command)?.[1];
      if (text === undefined) {
        this.key(/ (\w+) ;/.exec(command)![1]!);
      } else {
        this.prompt += text;
      }
      return "sent";
    }
    throw new Error(`unexpected tmux ${args.join(" ")}`);
  }

  private screen(history: boolean): string {
    const input =
      this.dialog !== null
        ? [this.dialog]
        : this.menu === null
          ? ["────────", `\u001b[39m❯\u00a0${this.prompt}`, "────────", this.footer]
          : [
              "  Remote Control",
              ...this.items.map((item, index) => `  ${index === this.menu ? "❯" : " "} ${item}`),
              "  Enter to select",
            ];
    return [...this.lines.slice(history ? 0 : this.top), ...input].join("\n");
  }

  private key(key: string): void {
    if (this.menu !== null) {
      this.submitted.push(key);
      if (this.ignored.has(key)) {
        return;
      }
      if (key === "Up") {
        this.menu = (this.menu + this.items.length - 1) % this.items.length;
        return;
      }
      if (key === "Enter" && this.menu === 0) {
        this.registration = null;
        this.lines.push("  ⎿  Remote Control disconnected.");
      }
      this.menu = null;
      return;
    }
    const command = this.prompt;
    this.prompt = "";
    this.submitted.push(command);
    if (!this.ignored.has(command)) {
      this.run(command);
    }
    this.after(command);
  }

  private run(command: string): void {
    const [name, argument] = command.split(" ");
    this.lines.push(`❯ ${command}`);
    if (name === "/remote-control" && this.registration === null) {
      this.register();
    } else if (name === "/remote-control") {
      this.menu = this.items.length - 1;
    } else if (name === "/rename") {
      this.lines.push(`  ⎿  Session renamed to: ${argument}`);
    } else if (name === "/cd") {
      this.process.cwd = argument!;
      this.lines.push(`  ⎿  Moved to ${argument}`);
    }
  }
}
