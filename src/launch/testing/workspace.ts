// A workspace whose tmux server, process table and harness frontends are simulated, so that the commands run
// for real against them.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { TestContext } from "vitest";

import { MissingPiRoam } from "../pi/roam.ts";
import { identity } from "../sessions/plan.ts";
import { operatorMessageId } from "../instructions/startupInstructions.ts";
import type { Pane, Ports, ProcessInfo, RoamRequest } from "../types.ts";
import { virtualClock } from "./clock.ts";
import { coordinationKit, type FixtureCrew, type FixtureState } from "./coordinationKit.ts";
import { CHANNELS_DIALOG } from "./fakeClaude.ts";
import { installKit } from "./installedKit.ts";

export const SOCKET = "/run/codex/control.sock";
/** A conversation ID. */
export const id = (index: number): string =>
  `10000000-0000-4000-8000-${`${index}`.padStart(12, "0")}`;

const MARKERS: Record<string, string> = {
  "@session-name": "name",
  "@session-harness": "harness",
  "@session-conversation": "conversation",
  "@session-marker": "marker",
};

/** A frontend in a pane, and how it answers keys and signals. */
export class Frontend {
  readonly pane: Pane;
  readonly process: ProcessInfo;
  running = true;
  /** A turn runs. */
  busy = false;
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
      this.dialog = null;
    }
  }

  screen(): string {
    const footer = this.busy ? "  esc to interrupt" : "  ? for shortcuts";
    return this.dialog ?? ["Welcome", "────", `❯\u00a0${this.draft}`, "────", footer].join("\n");
  }
}

/** The arguments of the frontend in the shell command COMMAND that a launch gives tmux. */
const frontendArgs = (command: string): string[] => {
  const quoted = [...command.slice(command.indexOf("exec ")).matchAll(/'((?:[^']|'\\'')*)'/g)].map(
    ([, value = ""]) => value.replaceAll("'\\''", "'"),
  );
  return quoted.slice(
    quoted.findIndex((value) => ["claude", "codex", "pi", "vibe"].includes(value)),
  );
};

/**
 * A workspace of CREWS, whose directories exist, with no session running. SETTINGS are those of
 * workspace-kit.json.
 */
export function workspace(
  t: TestContext,
  crews: (root: string) => FixtureCrew[],
  settings: Record<string, unknown> = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "workspace-kit-")));
  t.onTestFinished(() => rmSync(root, { recursive: true }));
  writeFileSync(
    join(root, "workspace-kit.json"),
    JSON.stringify({ schema: 7, tmuxSessionSuffix: "fixture", ...settings }),
  );
  installKit(root);
  const sent: string[][] = [];
  const state: FixtureState = {
    revision: 1,
    codexControlSocket: SOCKET,
    crews: crews(root),
    send: (args) => {
      sent.push(args);
      const id = operatorMessageId(args[args.indexOf("--key") + 1]!);
      return { message: { id, state: "sent" }, wake: { status: "accepted" } };
    },
  };
  for (const { cwd } of state.crews) {
    mkdirSync(cwd, { recursive: true });
  }
  const ck = coordinationKit(state);
  const clock = virtualClock();
  const frontends: Frontend[] = [];
  const tmuxCalls: string[][] = [];
  const signals: [number, string][] = [];
  const hooks: { launch?: (frontend: Frontend) => void } = {};
  let created = 0;
  let pids = 100;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let report: any;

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
    if (found.harness === "vibe" || found.harness === "pi") {
      // The Vibe hook or the Pi extension records the session.
      const conversation = found.conversation ?? argv[argv.indexOf("--session-id") + 1];
      const member = state.crews
        .flatMap(({ sessions }) => sessions)
        .find((session) => session.conversation === conversation)!;
      const { cwd, pid, startTime } = process;
      member.frontend = { conversation, cwd, pid, startTime };
    }
    hooks.launch?.(frontend);
    return pane.pane;
  };
  const frontendOf = (paneId: string | undefined): Frontend | undefined =>
    frontends.find(({ pane }) => pane.pane === paneId);

  const tmux = (args: string[]): string => {
    tmuxCalls.push(args);
    const target = args[args.indexOf("-t") + 1];
    switch (args[0]) {
      case "list-sessions":
        return [...new Set(frontends.map(({ pane }) => pane.tmuxSession))].join("\n");
      case "list-windows":
        return frontends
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
        const window = args[args.indexOf("-n") + 1]!;
        const tmuxSession = `${identity(SOCKET, frontendArgs(args.at(-1)!))!.harness}-fixture`;
        const windows = frontends.map(({ pane }) => `@${pane.pane.slice(1)}`);
        if (args.includes("-t") && ![...windows, `${tmuxSession}:`].includes(target!)) {
          throw new Error(`can't find window: ${target}`);
        }
        const pane = { pane: `%${frontends.length + 1}`, tmuxSession, window, frontends: [] };
        return launch(args, pane);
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
      case "rename-window":
        frontendOf(target)!.pane.window = args.at(-1)!;
        return "";
      case "capture-pane":
        return frontendOf(target)!.screen();
      case "display-message":
        return `0\n${frontendOf(target)!.screen()}`;
      case "send-keys":
        frontendOf(target)!.receive(args.at(-1)!);
        return "";
      case "if-shell":
        frontendOf(target)!.receive(/ (\S+) ;/.exec(args.at(-1)!)![1]!);
        return "sent";
      default:
        return "";
    }
  };

  /** The sessions of the Pi Roam server, whose requests are in `asked`. */
  const roam = {
    asked: [] as RoamRequest[],
    failure: undefined as string | undefined,
    root,
    sessions: new Map<string, { name: string; folder: string; state: string }>(),
  };
  const piRoam = (_server: string, request: RoamRequest): unknown => {
    roam.asked.push(request);
    if (roam.failure !== undefined) {
      throw roam.failure === "missing" ? new MissingPiRoam() : new Error(roam.failure);
    }
    const ok = (reply: object) => ({ ok: true, root: roam.root, ...reply });
    if (request.op === "list") {
      const row = (session: string) =>
        roam.sessions.get(session) ?? { name: null, state: "missing" };
      return ok({ sessions: request.sessions.map((session) => ({ session, ...row(session) })) });
    }
    if (request.op === "create") {
      const session = id(800 + ++created);
      roam.sessions.set(session, { name: request.name, folder: request.folder, state: "idle" });
      return ok({ session });
    }
    const session = roam.sessions.get(request.session);
    if (!session) {
      return { ok: false, error: "no such session" };
    }
    if (request.op === "name") {
      session.name = request.name;
    } else {
      session.state = request.op === "archive" ? "archived" : "idle";
    }
    return ok({});
  };

  const ports: Ports = {
    env: { HOME: join(root, "home") },
    ck,
    dk: () => ({ status: 1, stdout: "", stderr: "unused" }),
    ...clock,
    tmux,
    processes: () => frontends.filter(({ running }) => running).map(({ process }) => process),
    panes: () => frontends.map(({ pane }) => pane),
    signal: (pid, signal) => {
      signals.push([pid, signal]);
      frontends
        .find((frontend) => frontend.running && frontend.process.pid === pid)!
        .receive(signal);
    },
    harnessExtension: (_root, harness) => `/kit/${harness}`,
    piRoam,
    piRoamStart: () => {},
    codexServerStart: () => {},
    codexTrust: async () => true,
    codexThreadStart: async () => id(900 + ++created),
    codexThreadName: async () => "unchanged",
    codexThreadGrouping: async () => "unchanged",
    codexThreadGroup: async (_socket, { nativeCwd }) => ({ directory: nativeCwd, idle: true }),
    codexInterrupt: async () => false,
    output: (text) => (report = JSON.parse(text)),
  };
  return {
    ck,
    /** The frontend of the session NAME. */
    frontend: (name: string) => frontends.findLast(({ pane }) => pane.window === name)!,
    frontends,
    clock,
    launches: () =>
      tmuxCalls.filter(([name]) => ["new-session", "new-window", "respawn-pane"].includes(name!)),
    /** Change each frontend as it launches. */
    onLaunch: (change: (frontend: Frontend) => void) => (hooks.launch = change),
    ports,
    roam,
    root,
    run: async (
      command: (ports: Ports, argv: string[]) => number | Promise<number>,
      ...args: string[]
    ) => ({ code: await command(ports, [...args, "--root", root]), report }),
    sent,
    signals,
    state,
    tmuxCalls,
  };
}

/** A temporary directory for a workspace root, which the end of the test T deletes. */
export function emptyRoot(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "workspace-kit-root-"));
  t.onTestFinished(() => rmSync(root, { recursive: true }));
  return root;
}

/** The codes of a report's problems. */
export const codes = (report: { problems: { code: string }[] }): string[] =>
  report.problems.map(({ code }) => code);
