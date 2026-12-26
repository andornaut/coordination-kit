// A Coordination Kit CLI port that serves its JSON output from a mutable state.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { CkPort, ProcessResult, Work } from "../types.ts";

/** A session of a `crew list` entry. Tests may set any field, including invalid values. */
export interface FixtureSession {
  name: string;
  harness: string;
  conversation: string;
  joinedAt: string;
  clearedFrom: string[];
  codexResetFrom: string[];
  frontend: unknown;
}

/** A `crew list` entry. */
export interface FixtureCrew {
  address: string;
  app: string;
  short: string;
  crew: string | null;
  default: boolean;
  base: string;
  cwd: string;
  codexNativeCwd: string;
  claudeLaunchCwd: string;
  instructions: string | null;
  sessions: FixtureSession[];
}

const nameOf = (base: string, index: number): string => (index ? `${base}-${index + 1}` : base);

const session = (name: string, fields: Partial<FixtureSession>): FixtureSession => ({
  name,
  harness: "codex",
  conversation: "",
  joinedAt: "2026-12-20T00:00:00.000Z",
  clearedFrom: [],
  codexResetFrom: [],
  frontend: null,
  ...fields,
});

/**
 * The crew ADDRESS with SESSIONS, which run on Codex and are named after the crew's base unless they
 * say otherwise. The base is the app of a crew without a slash, else `SHORT-CREW`.
 */
export function crew(
  address: string,
  fields: Partial<Omit<FixtureCrew, "sessions">> = {},
  ...sessions: Partial<FixtureSession>[]
): FixtureCrew {
  const [app = "", name = null] = address.split("/");
  const short = fields.short ?? app;
  const base = fields.base ?? (name === null ? app : `${short}-${name}`);
  const cwd = fields.cwd ?? "/workspace";
  return {
    address,
    app,
    crew: name,
    default: name === null,
    codexNativeCwd: cwd,
    claudeLaunchCwd: cwd,
    instructions: null,
    ...fields,
    short,
    base,
    cwd,
    sessions: sessions.map((entry, index) => session(entry.name ?? nameOf(base, index), entry)),
  };
}

export interface FixtureState {
  revision: number;
  crews: FixtureCrew[];
  root?: string;
  stateDir?: string;
  codexControlSocket?: string | null;
  /** Each listed app's instructions file by app ID; an app without an entry has none. */
  appInstructions?: Record<string, string | null>;
  questions?: unknown[];
  paused?: boolean;
  /** Problems `check` reports; it exits 1 when there are any. */
  problems?: unknown[];
  /** Warnings `check` reports. */
  warnings?: unknown[];
  /** The `crew check` problem code of a session, by name. */
  failures?: Record<string, "codex-socket-unavailable" | "conversation-missing">;
  /** The work items of a session, by name. */
  work?: Record<string, Work>;
  /** What `work list` prints; defaults to no apps and no items. */
  workList?: { apps?: unknown[]; items?: unknown[] };
  /** What `msg send` prints; defaults to a stored message with an accepted wake. */
  send?: (args: string[]) => unknown;
  /** The store sections `status` prints; defaults to an available store with nothing recorded. */
  coordination?: {
    store?: unknown;
    pendingQuestions?: unknown[];
    unread?: unknown[];
    staleServers?: unknown[];
  };
}

type FixturePort = CkPort & {
  calls: { root: string; args: string[] }[];
  state: FixtureState;
};

const NO_WORK: Work = { items: [], lost: [] };
const FAILURES = {
  "codex-socket-unavailable": "the Codex control socket does not answer",
  "conversation-missing": "its harness has no such conversation",
};

/** The arguments of each call among CALLS that starts with COMMAND. */
export const callsOf = ({ calls }: Pick<FixturePort, "calls">, command: string): string[][] =>
  calls.map(({ args }) => args).filter((args) => args.join(" ").startsWith(command));

function crewList(state: FixtureState, root: string) {
  const apps = state.crews.filter(
    ({ app }, index) => state.crews.findIndex((entry) => entry.app === app) === index,
  );
  return {
    schema: 1,
    revision: state.revision,
    root: state.root ?? root,
    stateDir: state.stateDir ?? join(root, ".coordination-kit"),
    codexControlSocket: state.codexControlSocket ?? null,
    apps: apps.map(({ app, cwd, short }) => ({
      app,
      name: app,
      path: cwd,
      branch: "main",
      short,
      instructions: state.appInstructions?.[app] ?? null,
    })),
    crews: state.crews.map((entry) => ({
      ...entry,
      sessions: entry.sessions.map((member, index) => ({ lead: index === 0, ...member })),
    })),
  };
}

function crewCheck(state: FixtureState, addresses: string[]) {
  const problems: { code: string; message: string; subject: string }[] = [];
  const sessions = state.crews
    .filter(({ address }) => !addresses.length || addresses.includes(address))
    .flatMap(({ address, sessions: members }) =>
      members.map(({ conversation, harness, name }) => {
        const code = state.failures?.[name];
        if (code) {
          problems.push({ code, message: `${name}: ${FAILURES[code]}`, subject: name });
        }
        return {
          name,
          crew: address,
          harness,
          conversation,
          exists:
            ["vibe", "pi", "pi-roam"].includes(harness) || code === "codex-socket-unavailable"
              ? null
              : code === undefined,
          running: null,
          socket: harness === "codex" ? code !== "codex-socket-unavailable" : null,
          ...(state.work?.[name] ?? NO_WORK),
        };
      }),
    );
  const ok = !problems.length;
  return { schema: 1, ok, revision: state.revision, problems, warnings: [], sessions };
}

function crewJoin(state: FixtureState, args: string[]): unknown {
  const [, , address, , harness, , conversation] = args as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const { base, sessions } = state.crews.find((entry) => entry.address === address)!;
  let member = sessions.find((entry) => entry.conversation === conversation);
  const joined = member === undefined;
  if (!member) {
    const names = new Set(state.crews.flatMap((entry) => entry.sessions.map(({ name }) => name)));
    let index = 0;
    while (names.has(nameOf(base, index))) {
      index++;
    }
    member = session(nameOf(base, index), { harness, conversation });
    sessions.push(member);
    state.revision++;
  }
  const { joinedAt, name } = member;
  const work = state.work?.[name] ?? NO_WORK;
  // The start of a session ends the report of what it lost before.
  if (state.work?.[name]) {
    state.work[name] = { ...work, lost: [] };
  }
  const lead = sessions[0] === member;
  return {
    schema: 1,
    joined,
    crew: address,
    session: { name, harness, conversation, lead, joinedAt },
    ...work,
    counts: {},
    next: "coordination-kit msg inbox",
  };
}

/**
 * A port for STATE. Like Coordination Kit, it reports the --root it was given, a state directory
 * beneath it, and every app of the listed crews with its first crew's cwd as its path. Tests mutate the
 * state between calls to simulate concurrent writes.
 */
export function coordinationKit(state: FixtureState): FixturePort {
  const calls: { root: string; args: string[] }[] = [];
  const port = (root: string, args: string[]): ProcessResult => {
    calls.push({ root, args });
    const command = args.slice(0, 2).join(" ");
    let reply;
    let passed = true;
    if (command === "crew list") {
      reply = crewList(state, root);
    } else if (command === "crew check") {
      reply = crewCheck(state, args.slice(2));
      passed = reply.ok;
    } else if (command === "crew join") {
      reply = crewJoin(state, args);
    } else if (command === "crew transfer") {
      const harness = args.at(-1);
      reply = {
        schema: 1,
        crews: args.slice(2, -2).map((address) => {
          const { sessions } = state.crews.find((entry) => entry.address === address)!;
          const previous = sessions[0]!.name;
          const at = sessions.findIndex((member) => member.harness === harness);
          sessions.unshift(...sessions.splice(at, 1));
          state.revision++;
          return { crew: address, lead: sessions[0]!.name, harness, previous };
        }),
      };
    } else if (command === "check") {
      const { problems = [], warnings = [] } = state;
      passed = !problems.length;
      reply = { schema: 1, apps: [], ok: passed, problems, warnings };
    } else if (args[0] === "status") {
      const coordination = { store: { status: "available" }, ...state.coordination };
      reply = {
        schema: 5,
        root: state.root ?? root,
        filters: { addresses: [] },
        pendingQuestions: [],
        unread: [],
        staleServers: [],
        ...coordination,
        complete: (coordination.store as { status?: unknown }).status !== "unavailable",
        wakes: { paused: Boolean(state.paused) },
      };
    } else if (command === "work list") {
      const { store = { status: "available" } } = state.coordination ?? {};
      reply = { schema: 1, apps: [], items: [], store, ...state.workList };
    } else if (command === "crew add") {
      const file = join(state.root!, "coordination-kit.json");
      const config = JSON.parse(readFileSync(file, "utf8"));
      const [id, name] = args[2]!.split("/") as [string, string];
      const app = config.apps[id];
      Object.assign(app, { crews: [...(app.crews ?? ["main"]), name] });
      app.defaultCrew ??= "main";
      writeFileSync(file, JSON.stringify(config));
      reply = { schema: 1, workFiles: [] };
    } else if (args[0] === "init") {
      reply = { schema: 1, instructions: [] };
    } else if (command === "question list") {
      reply = { schema: 1, questions: state.questions ?? [] };
    } else if (command === "wake pause" || command === "wake resume") {
      state.paused = command === "wake pause";
      reply = { schema: 1, paused: state.paused };
    } else if (command === "msg send") {
      reply = state.send?.(args) ?? { message: { state: "sent" }, wake: { status: "accepted" } };
    } else {
      return { status: 2, stdout: "", stderr: `unknown command ${command}` };
    }
    return { status: passed ? 0 : 1, stdout: JSON.stringify(reply), stderr: "" };
  };
  return Object.assign(port, { calls, state });
}
