// A workspace whose tmux server, process table and harness frontends are simulated, so that the
// commands run for real against them.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { TestContext } from "vitest";

import { identity } from "../sessions/plan.ts";
import type { Pane, Ports, ProcessInfo } from "../types.ts";
import { virtualClock } from "./clock.ts";
import type { command as commandOf } from "./command.ts";
import {
  coordinationKit,
  type FixtureRole,
  type FixtureState,
  type Message,
} from "./coordinationKit.ts";
import { CHANNELS_DIALOG } from "./fakeClaude.ts";
import { installKit } from "./installedKit.ts";
import { fakePiRoam } from "./piRoam.ts";
import { writeSettings } from "./settings.ts";

export const SOCKET = "/run/codex/control.sock";
/** A conversation ID. */
export const id = (index: number): string =>
  `10000000-0000-4000-8000-${`${index}`.padStart(12, "0")}`;

type Command = ReturnType<typeof commandOf>;

const MARKERS: Record<string, string> = {
  "@session-name": "name",
  "@session-harness": "harness",
  "@session-conversation": "conversation",
  "@session-marker": "marker",
};

/** The width of each pane, and the row of its cursor, in the editor of Codex or Pi. */
const WIDTH = 40;
const CURSOR = 3;

/** A frontend in a pane, and how it answers keys and signals. */
export class Frontend {
  readonly pane: Pane;
  readonly process: ProcessInfo;
  running = true;
  /** tmux closed the pane. */
  closed = false;
  /** A turn runs. */
  busy = false;
  /** What Grok or Vibe shows above its prompt. */
  said = "";
  /** A background job of Claude runs. */
  job = false;
  /** What the prompt holds. */
  draft = "";
  /** Shown instead of the prompt. */
  dialog: string | null = null;
  /** Keys and signals without an effect. */
  readonly ignored = new Set<string>();
  /** The keys and signals it got, in order. */
  readonly received: string[] = [];
  #exits = 0;

  constructor(pane: Pane, process: ProcessInfo) {
    this.pane = pane;
    this.process = process;
  }

  /** The frontend ends, and its pane stays. */
  exit(): void {
    this.running = false;
    this.pane.dead = true;
    this.pane.frontends = [];
  }

  receive(input: string): void {
    this.received.push(input);
    if (this.ignored.has(input)) {
      return;
    }
    if (input.startsWith("SIG")) {
      this.exit();
    } else if (input === "C-c") {
      this.busy = false;
      this.draft = "";
      this.dialog = null;
      this.#exits = 0;
    } else if (
      input === "C-d" &&
      !this.busy &&
      !this.draft &&
      !this.dialog &&
      ++this.#exits === 2
    ) {
      this.exit();
    } else if (input === "Enter") {
      if (this.dialog === null && this.draft.startsWith("/cd ")) {
        this.process.cwd = this.draft.slice("/cd ".length);
        this.draft = "";
      }
      this.dialog = null;
    }
  }

  screen(): string {
    if (this.process.harness === "pi") {
      const rule = "─".repeat(WIDTH);
      const top = this.busy ? `── ⠸ Working ${"─".repeat(WIDTH - 13)}` : rule;
      return this.dialog ?? ["Welcome", "", top, this.draft, rule, "~/ada"].join("\n");
    }
    if (this.process.harness === "codex") {
      const rule = "─".repeat(WIDTH);
      const status = this.busy ? "• Working (1s • esc to interrupt)" : "";
      const text = this.draft || "\u001b[2mAsk Codex to do anything\u001b[0m";
      return this.dialog ?? ["Welcome", status, rule, `› ${text}`, rule, "  ~/ada"].join("\n");
    }
    if (this.process.harness === "grok") {
      const keys = this.busy
        ? "Shift+Tab:mode  │  Ctrl+c:cancel"
        : this.draft
          ? "Enter:send  │  Shift+Tab:mode"
          : "Shift+Tab:mode";
      return this.dialog ?? [this.said, "╭───╮", `│ ❯ ${this.draft} │`, "╰───╯", keys].join("\n");
    }
    if (this.process.harness === "vibe") {
      const rule = "─".repeat(WIDTH);
      const banner = "   ⠸⠤⠤⠤⠭⠦⠵⠬⠆  Type /help for more information";
      return this.dialog ?? [banner, "", this.said, "", rule, ">", rule, "~/ada"].join("\n");
    }
    const job = this.job ? "  ⏵⏵ auto mode on · 1 shell · ← 1 agent · ↓ to manage" : "";
    const footer = this.busy ? "  esc to interrupt" : job || "  ? for shortcuts";
    return this.dialog ?? ["Welcome", "────", `❯\u00a0${this.draft}`, "────", footer].join("\n");
  }
}

/** The words of the shell command COMMAND, which quotes with single quotes only. */
export const shellWords = (command: string): string[] =>
  [...command.matchAll(/(?:[^\s'\\]|\\.|'[^']*')+/g)].map(([word]) =>
    word.replaceAll(
      /\\(.)|'([^']*)'/g,
      (_all, plain?: string, quoted?: string) => plain ?? quoted ?? "",
    ),
  );

/** The arguments of the frontend in the shell command COMMAND that a launch gives tmux. */
const frontendArgs = (command: string): string[] => {
  const words = shellWords(command.slice(command.indexOf("exec ")));
  if (words.includes("--")) {
    // Vibe with the relay of the kit.
    return ["vibe", ...words.slice(words.indexOf("--") + 1)];
  }
  return words.slice(
    words.findIndex((word) => ["claude", "codex", "grok", "pi", "vibe"].includes(word)),
  );
};

/**
 * A workspace of ADDRESSES, whose directories exist, with no session running. SETTINGS are those of
 * `launch`.
 */
export function workspace(
  t: TestContext,
  roles: (root: string) => FixtureRole[],
  settings: Record<string, unknown> = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "launch-")));
  t.onTestFinished(() => rmSync(root, { recursive: true }));
  writeSettings(root, settings);
  installKit(root);
  const sent: Message[] = [];
  const state: FixtureState = {
    revision: 1,
    codexControlSocket: SOCKET,
    roles: roles(root),
    root,
    send: (message) => {
      sent.push(message);
      return undefined;
    },
  };
  for (const { cwd } of state.roles) {
    mkdirSync(cwd, { recursive: true });
  }
  const ck = coordinationKit(state);
  const clock = virtualClock();
  const frontends: Frontend[] = [];
  const tmuxCalls: string[][] = [];
  const signals: [number, string][] = [];
  const hooks: { launch?: (frontend: Frontend) => void } = {};
  let created = 0;
  let madeSession = "";
  let pids = 100;

  const launch = (args: string[], pane: Pane): string => {
    const argv = frontendArgs(args.at(-1)!);
    const found = identity(SOCKET, argv)!;
    const process: ProcessInfo = {
      pid: ++pids,
      ppid: 1,
      startTime: String(5000 + pids),
      cwd: args[args.indexOf("-c") + 1]!,
      ...found,
    };
    Object.assign(pane, { dead: false, shell: false, frontends: [process] });
    pane.title = `host | ${String(found.conversation).slice(0, 29)}...`;
    const frontend = new Frontend(pane, process);
    frontend.dialog = found.harness === "claude" ? CHANNELS_DIALOG : null;
    const at = frontends.findIndex((other) => other.pane === pane);
    if (at < 0) {
      frontends.push(frontend);
    } else {
      frontends[at] = frontend;
    }
    if (["grok", "pi", "vibe"].includes(found.harness)) {
      // The Pi extension, the companion of Grok or the relay of Vibe records the session.
      const conversation = found.conversation ?? argv[argv.indexOf("--session-id") + 1];
      const member = state.roles
        .flatMap(({ sessions }) => sessions)
        .find((session) => session.conversation === conversation)!;
      const { cwd, pid, startTime } = process;
      member.frontend = {
        conversation: conversation!,
        cwd: cwd!,
        pid: pid!,
        startTime: startTime!,
      };
    }
    hooks.launch?.(frontend);
    return pane.pane;
  };
  const open = () => frontends.filter(({ closed }) => !closed);
  const frontendOf = (paneId: string | undefined): Frontend | undefined =>
    frontends.find(({ pane }) => pane.pane === paneId);

  const tmux = (args: string[]): string => {
    tmuxCalls.push(args);
    const target = args[args.indexOf("-t") + 1];
    switch (args[0]) {
      case "list-sessions":
        return [...new Set(open().map(({ pane }) => pane.tmuxSession))].join("\n");
      case "list-windows":
        return open()
          .filter(({ pane }) => pane.tmuxSession === target)
          .map(({ pane }) =>
            args[args.indexOf("-F") + 1]!.replace("#{window_id}", `@${pane.pane.slice(1)}`)
              .replace("#{window_name}", pane.window)
              // As tmux prints a tab without a UTF-8 locale.
              .replaceAll("\t", "_"),
          )
          .join("\n");
      case "new-session":
      case "new-window": {
        if (!args.includes("-n")) {
          // The first window of a tmux session to which a pane then moves.
          madeSession = args[args.indexOf("-s") + 1]!;
          return "@0";
        }
        const window = args[args.indexOf("-n") + 1]!;
        const beside = frontends.find(({ pane }) => `@${pane.pane.slice(1)}` === target);
        const tmuxSession =
          args[0] === "new-session" ? args[args.indexOf("-s") + 1]! : beside?.pane.tmuxSession;
        if (tmuxSession === undefined) {
          throw new Error(`can't find window: ${target}`);
        }
        const pane = { pane: `%${frontends.length + 1}`, tmuxSession, window, frontends: [] };
        return launch(args, pane);
      }
      case "move-window": {
        const beside = frontends.find(({ pane }) => `@${pane.pane.slice(1)}` === target);
        frontendOf(args[args.indexOf("-s") + 1])!.pane.tmuxSession =
          target === "@0" ? madeSession : beside!.pane.tmuxSession;
        return "";
      }
      case "respawn-pane":
        return launch(args, frontendOf(target)!.pane);
      case "set-option": {
        const key = MARKERS[args[4]!];
        if (key) {
          Object.assign(frontendOf(target)!.pane, { [key]: args[5] });
        }
        return "";
      }
      case "kill-pane":
        frontendOf(target)!.closed = true;
        return "";
      case "rename-window":
        frontendOf(target)!.pane.window = args.at(-1)!;
        return "";
      case "capture-pane":
        return frontendOf(target)!.screen();
      case "display-message":
        if (args.at(-1) === "#{pane_dead}") {
          return frontendOf(target)!.pane.dead ? "1" : "0";
        }
        return `0 ${CURSOR} ${WIDTH}\n${frontendOf(target)!.screen()}`;
      case "send-keys":
        frontendOf(target)!.receive(args.at(-1)!);
        return "";
      case "if-shell": {
        const keys = args.at(-1)!;
        const text = / -l "(.*)" ;/.exec(keys)?.[1];
        if (text === undefined) {
          frontendOf(target)!.receive(/ (\S+) ;/.exec(keys)![1]!);
        } else {
          frontendOf(target)!.draft += text;
        }
        return "sent";
      }
      default:
        return "";
    }
  };

  const { piRoam, roam } = fakePiRoam();
  const archived: string[] = [];

  const ports: Ports = {
    env: { HOME: join(root, "home") },
    coordination: ck,
    dk: () => ({ status: 1, stdout: "", stderr: "unused" }),
    ...clock,
    tmux,
    processes: () => frontends.filter(({ running }) => running).map(({ process }) => process),
    panes: () => open().map(({ pane }) => pane),
    signal: (pid, signal) => {
      signals.push([pid, signal]);
      frontends
        .find((frontend) => frontend.running && frontend.process.pid === pid)!
        .receive(signal);
    },
    piRoam,
    piRoamStart: () => {},
    codexBusy: async () => false,
    updateHarness: async () => {},
    codexServerStart: () => {},
    codexTrust: async () => true,
    codexThreadStart: async () => id(900 + ++created),
    codexThreadName: async () => "unchanged",
    codexThreadArchive: async (_socket, thread) => void archived.push(thread),
    vibeArchive: async (_env, conversations) => void archived.push(...conversations),
    codexThreadGrouping: async () => "unchanged",
    codexThreadGroup: async (_socket, { root: directory }) => ({ directory, idle: true }),
    codexInterrupt: async () => false,
  };
  return {
    /** The Codex and Vibe conversations that were archived. */
    archived,
    ck,
    /** The frontend of the session NAME, by the marker of its pane. */
    frontend: (name: string) =>
      frontends.findLast(({ pane }) => (pane.name || pane.window) === name)!,
    frontends,
    clock,
    launches: () =>
      tmuxCalls.filter(
        (args) =>
          ["new-session", "new-window", "respawn-pane"].includes(args[0]!) && args.includes("-c"),
      ),
    /** Change each frontend as it launches. */
    onLaunch: (change: (frontend: Frontend) => void) => (hooks.launch = change),
    ports,
    roam,
    root,
    run: (command: Command, ...args: string[]) => command(ports, root, args),
    sent,
    signals,
    state,
    tmuxCalls,
  };
}

/** Put an installation of Vibe, whose files do nothing, in ROOT, and return its folder for the PATH. */
export function installVibe(root: string): string {
  const bin = join(root, "vibe", "bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["python3", "vibe", "vibe-app-server"]) {
    writeFileSync(join(bin, name), "#!/bin/sh\n", { mode: 0o755 });
  }
  return bin;
}

/** A temporary directory for a workspace root, which the end of the test T deletes. */
export function emptyRoot(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "launch-root-"));
  t.onTestFinished(() => rmSync(root, { recursive: true }));
  return root;
}

/** The codes of a report's problems. */
export const codes = (report: { problems: { code: string }[] }): string[] =>
  report.problems.map(({ code }) => code);
