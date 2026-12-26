// The crews, messages and work of a root in memory.
import { OPERATOR } from "../../core/address.ts";
import { keyedMessageId } from "../../core/ids.ts";
import type { Harness } from "../../registry/schema.ts";
import type {
  Coordination,
  CoordinationStore,
  CrewEntry,
  FrontendProof,
  StoredMessage,
  Work,
  WorkList,
} from "../coordination.ts";

/** A session of a crew. */
export interface FixtureSession {
  name: string;
  harness: Harness;
  conversation: string;
  clearedFrom: string[];
  codexResetFrom: string[];
  frontend: FrontendProof | null;
}

/** A crew with its sessions, the lead first. */
export type FixtureCrew = { -readonly [K in keyof Omit<CrewEntry, "sessions">]: CrewEntry[K] } & {
  sessions: FixtureSession[];
};

const nameOf = (base: string, index: number): string => (index ? `${base}-${index + 1}` : base);

const session = (name: string, fields: Partial<FixtureSession>): FixtureSession => ({
  name,
  harness: "codex",
  conversation: "",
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
  { short, ...fields }: Partial<Omit<FixtureCrew, "sessions">> & { short?: string } = {},
  ...sessions: Partial<FixtureSession>[]
): FixtureCrew {
  const [app = "", name = null] = address.split("/");
  const base = fields.base ?? (name === null ? app : `${short ?? app}-${name}`);
  const cwd = fields.cwd ?? "/workspace";
  return {
    address,
    app,
    codexNativeCwd: cwd,
    claudeLaunchCwd: cwd,
    instructions: null,
    ...fields,
    base,
    cwd,
    sessions: sessions.map((entry, index) => session(entry.name ?? nameOf(base, index), entry)),
  };
}

export interface FixtureState {
  root: string;
  revision: number;
  crews: FixtureCrew[];
  codexControlSocket?: string;
  /** Each app's instructions file by app ID; an app without an entry has none. */
  appInstructions?: Record<string, string | null>;
  paused?: boolean;
  /** The `crew check` problem code of a session, by name. */
  failures?: Record<string, "codex-socket-unavailable" | "conversation-missing">;
  /** The work items of a session, by name. */
  work?: Record<string, Work>;
  /** By default no apps and no items. */
  workList?: Partial<WorkList>;
  /** What becomes of a message, by default stored with an accepted wake. */
  send?: (message: Message) => Partial<StoredMessage> | undefined;
  /** By default an available store with nothing recorded. */
  store?: Partial<CoordinationStore>;
}

export type Message = Parameters<Coordination["sendMessage"]>[0];

type Name = keyof Coordination;

export interface FixtureCoordination extends Coordination {
  readonly calls: { readonly name: Name; readonly args: readonly unknown[] }[];
  readonly state: FixtureState;
}

const NO_WORK: Work = { items: [], lost: [] };
const FAILURES = {
  "codex-socket-unavailable": "the Codex control socket does not answer",
  "conversation-missing": "its harness has no such conversation",
};

/** The arguments of each call among CALLS of the method NAME. */
export const callsOf = (
  { calls }: Pick<FixtureCoordination, "calls">,
  name: Name,
): (readonly unknown[])[] => calls.filter((call) => call.name === name).map(({ args }) => args);

/**
 * The coordination of STATE. Tests mutate the state between calls to simulate concurrent writes, and
 * replace a method to make it fail.
 */
export function coordinationKit(state: FixtureState): FixtureCoordination {
  const calls: { name: Name; args: readonly unknown[] }[] = [];
  const crewAt = (address: string) => state.crews.find((entry) => entry.address === address)!;
  const coordination: Coordination = {
    crewList: () => ({
      revision: state.revision,
      root: state.root,
      codexControlSocket: state.codexControlSocket ?? "/run/codex.sock",
      apps: Object.fromEntries(
        state.crews.map(({ app }) => [app, { instructions: state.appInstructions?.[app] ?? null }]),
      ),
      crews: Object.fromEntries(
        state.crews.map((entry) => [
          entry.address,
          { ...entry, sessions: entry.sessions.map(({ name }) => name) },
        ]),
      ),
      sessions: Object.fromEntries(
        state.crews.flatMap(({ address, app, claudeLaunchCwd, codexNativeCwd, cwd, sessions }) =>
          sessions.map((member, index) => [
            member.name,
            {
              ...structuredClone(member),
              crew: address,
              app,
              lead: index === 0,
              cwd,
              codexNativeCwd,
              claudeLaunchCwd,
            },
          ]),
        ),
      ),
    }),
    crewCheck: async (crews) => {
      const problems: { code: string; message: string; subject: string }[] = [];
      const sessions = crews.flatMap((address) =>
        crewAt(address).sessions.map(({ conversation, harness, name }) => {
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
      return { ok, revision: state.revision, sessions, problems, warnings: [] };
    },
    joinCrew: async ({ conversation, crew: address, harness }) => {
      const { base, sessions } = crewAt(address);
      let member = sessions.find((entry) => entry.conversation === conversation);
      if (!member) {
        const names = new Set(
          state.crews.flatMap((entry) => entry.sessions.map(({ name }) => name)),
        );
        let index = 0;
        while (names.has(nameOf(base, index))) {
          index++;
        }
        member = session(nameOf(base, index), { harness, conversation });
        sessions.push(member);
        state.revision++;
      }
      const { name } = member;
      const { items, lost } = state.work?.[name] ?? NO_WORK;
      // The start of a session ends the report of what it lost before.
      if (state.work?.[name]) {
        state.work[name] = { items, lost: [] };
      }
      return { name, items, lost };
    },
    transferLead: async (crews, harness) =>
      crews.map((address) => {
        const { sessions } = crewAt(address);
        const previous = sessions[0]!.name;
        const at = sessions.findIndex((member) => member.harness === harness);
        sessions.unshift(...sessions.splice(at, 1));
        state.revision++;
        return { crew: address, harness, lead: sessions[0]!.name, previous };
      }),
    rebindSession: async ({ from, name, to }) => {
      const member = state.crews
        .flatMap(({ sessions }) => sessions)
        .find((entry) => entry.name === name)!;
      member.conversation = to;
      member.codexResetFrom.push(from);
      state.revision++;
    },
    sendMessage: async (message) => ({
      id: keyedMessageId(OPERATOR, message.key),
      state: "sent",
      senderVerification: "declared",
      wake: "accepted",
      ...state.send?.(message),
    }),
    store: () => ({
      status: "available",
      pendingQuestions: [],
      unread: [],
      staleServers: [],
      ...state.store,
    }),
    wakesPaused: () => state.paused === true,
    setWakesPaused: async (paused) => void (state.paused = paused),
    workList: () => ({ apps: [], items: [], storeRead: true, ...state.workList }),
    piExtension: () => "/kit/pi",
  };
  const recorded = Object.fromEntries(
    Object.entries(coordination).map(([name, method]) => [
      name,
      (...args: unknown[]) => {
        calls.push({ name: name as Name, args });
        return (method as (...given: unknown[]) => unknown)(...args);
      },
    ]),
  ) as unknown as Coordination;
  return { ...recorded, calls, state };
}
