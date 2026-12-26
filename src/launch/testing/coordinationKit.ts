// The roles, messages and work of a root in memory.
import { OPERATOR } from "../../core/address.ts";
import { keyedMessageId } from "../../core/ids.ts";
import type { Harness } from "../../registry/schema.ts";
import type {
  Coordination,
  CoordinationStore,
  FrontendProof,
  RoleEntry,
  StoredMessage,
  Work,
} from "../coordination.ts";

/** A session of a role. */
export interface FixtureSession {
  name: string;
  harness: Harness;
  conversation: string;
  clearedFrom: string[];
  codexResetFrom: string[];
  frontend: FrontendProof | null;
}

/** A role with its sessions, the lead first. */
export type FixtureRole = { -readonly [K in keyof Omit<RoleEntry, "sessions">]: RoleEntry[K] } & {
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
 * The role ADDRESS with SESSIONS, which run on Codex and are named after the role's base unless
 * they say otherwise. The base is the project of a role without a slash, else `SHORT-ROLE`.
 */
export function role(
  address: string,
  { short, ...fields }: Partial<Omit<FixtureRole, "sessions">> & { short?: string } = {},
  ...sessions: Partial<FixtureSession>[]
): FixtureRole {
  const [project = "", name = null] = address.split("/");
  const base = fields.base ?? (name === null ? project : `${short ?? project}-${name}`);
  const cwd = fields.cwd ?? "/workspace";
  return {
    address,
    project,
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
  roles: FixtureRole[];
  codexControlSocket?: string;
  /** Each project's instructions file by project ID; a project without an entry has none. */
  projectInstructions?: Record<string, string | null>;
  paused?: boolean;
  /** The `session check` problem code of a session, by name. */
  failures?: Record<string, "codex-socket-unavailable" | "conversation-missing">;
  /** The work items of a session, by name. */
  work?: Record<string, Work>;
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
 * The coordination of STATE. Tests mutate the state between calls to simulate concurrent writes,
 * and replace a method to make it fail.
 */
export function coordinationKit(state: FixtureState): FixtureCoordination {
  const calls: { name: Name; args: readonly unknown[] }[] = [];
  const roleAt = (address: string) => state.roles.find((entry) => entry.address === address)!;
  const coordination: Coordination = {
    sessionList: () => ({
      revision: state.revision,
      root: state.root,
      codexControlSocket: state.codexControlSocket ?? "/run/codex.sock",
      projects: Object.fromEntries(
        state.roles.map(({ project }) => [
          project,
          { instructions: state.projectInstructions?.[project] ?? null },
        ]),
      ),
      roles: Object.fromEntries(
        state.roles.map((entry) => [
          entry.address,
          { ...entry, sessions: entry.sessions.map(({ name }) => name) },
        ]),
      ),
      sessions: Object.fromEntries(
        state.roles.flatMap(
          ({ address, claudeLaunchCwd, codexNativeCwd, cwd, project, sessions }) =>
            sessions.map((member, index) => [
              member.name,
              {
                ...structuredClone(member),
                address,
                project,
                lead: index === 0,
                cwd,
                codexNativeCwd,
                claudeLaunchCwd,
              },
            ]),
        ),
      ),
    }),
    sessionCheck: async (roles) => {
      const problems: { code: string; message: string; subject: string }[] = [];
      const sessions = roles.flatMap((address) =>
        roleAt(address).sessions.map(({ conversation, harness, name }) => {
          const code = state.failures?.[name];
          if (code) {
            problems.push({ code, message: `${name}: ${FAILURES[code]}`, subject: name });
          }
          return {
            name,
            address,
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
    joinSession: async ({ address, conversation, harness }) => {
      const { base, sessions } = roleAt(address);
      let member = sessions.find((entry) => entry.conversation === conversation);
      if (!member) {
        const names = new Set(
          state.roles.flatMap((entry) => entry.sessions.map(({ name }) => name)),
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
    transferLead: async (roles, harness) =>
      roles.map((address) => {
        const { sessions } = roleAt(address);
        const previous = sessions[0]!.name;
        const at = sessions.findIndex((member) => member.harness === harness);
        sessions.unshift(...sessions.splice(at, 1));
        state.revision++;
        return { address, harness, lead: sessions[0]!.name, previous };
      }),
    rebindSession: async ({ from, name, to }) => {
      const member = state.roles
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
      ...state.store,
    }),
    wakesPaused: () => state.paused === true,
    setWakesPaused: async (paused) => void (state.paused = paused),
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
