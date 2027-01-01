// The roles, messages and work of a root in memory.
import {
  isOneOff,
  itemOf,
  oneOffBase,
  OPERATOR,
  roleOf,
  splitAddress,
} from "../../core/address.ts";
import { keyedMessageId } from "../../core/ids.ts";
import type { Harness } from "../../registry/schema.ts";
import type {
  Coordination,
  CoordinationStore,
  FrontendProof,
  RoleEntry,
  SessionList,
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
  codexControlSocket?: SessionList["codexControlSocket"];
  /** Each project's instructions file by project ID; a project without an entry has none. */
  projectInstructions?: Record<string, string | null>;
  paused?: boolean;
  /** What the session check finds wrong with a session, by name. */
  failures?: Record<string, "codex-socket-unavailable" | "conversation-missing">;
  /** The work items of a session, by name. */
  work?: Record<string, Work>;
  /** The conversation that a `/clear` in the Vibe session started, by name. */
  clears?: Record<string, string>;
  /** What becomes of a message, by default stored with an accepted wake. */
  send?: (message: Message) => Partial<StoredMessage> | undefined;
  /** How many one-off tasks got an address. */
  tasks?: number;
  /** Why no work item can start. */
  refuseItem?: string;
  /** What becomes of a message that the caller sends. */
  tasked?: (message: Parameters<Coordination["sendAsCaller"]>[0]) => void;
  /** The IDs of the closed messages. */
  closed?: Set<string>;
  /** By default an available store with nothing recorded. */
  store?: Partial<CoordinationStore>;
}

export type Message = Parameters<Coordination["sendMessage"]>[0];

type Name = keyof Coordination;

interface FixtureCoordination extends Coordination {
  readonly calls: { readonly name: Name; readonly args: readonly unknown[] }[];
  readonly state: FixtureState;
}

const NO_WORK: Work = { items: [], lost: [] };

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
  /** The sessions that got an item. */
  const given = new Set<string>();
  const roleAt = (address: string) => state.roles.find((entry) => entry.address === address)!;
  const coordination: Coordination = {
    followClears: (names) => {
      const cleared = state.roles
        .flatMap(({ sessions }) => sessions)
        .filter(({ name }) => names.includes(name) && state.clears?.[name] !== undefined);
      for (const found of cleared) {
        found.clearedFrom = [found.conversation];
        found.conversation = state.clears![found.name]!;
        delete state.clears![found.name];
      }
      return cleared.length > 0;
    },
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
        state.roles.flatMap(({ address, base, cwd, project, sessions }) =>
          sessions.map((member, index) => [
            member.name,
            {
              ...structuredClone(member),
              title: base,
              address,
              project,
              lead: index === 0 && !isOneOff(address),
              cwd,
            },
          ]),
        ),
      ),
    }),
    sessionCheck: async (roles) => {
      const sessions = roles.flatMap((address) =>
        (roleAt(address)?.sessions ?? []).map(({ conversation, harness, name }) => {
          const code = state.failures?.[name];
          return {
            name,
            address,
            harness,
            conversation,
            exists:
              ["pi", "pi-roam"].includes(harness) ||
              (["grok", "vibe"].includes(harness) && code === undefined) ||
              code === "codex-socket-unavailable"
                ? null
                : code === undefined,
            running: null,
            socket: harness === "codex" ? code !== "codex-socket-unavailable" : null,
            ...(state.work?.[name] ?? NO_WORK),
          };
        }),
      );
      return { sessions };
    },
    itemAddress: async ({ address, item }) => {
      if (state.refuseItem !== undefined) {
        throw new Error(state.refuseItem);
      }
      return `${address}/${item.split(":")[1]!}`;
    },
    giveItem: async ({ address, harness, item }) => {
      const { sessions } = roleAt(`${address}/${item.split(":")[1]!}`);
      const { name } = sessions.find((member) => member.harness === harness)!;
      given.add(name);
      state.work = { ...state.work, [name]: { items: [item], lost: [] } };
      return { id: keyedMessageId(OPERATOR, item), unshared: null, unwoken: null, warnings: [] };
    },
    itemLosers: async () =>
      state.roles.flatMap(({ address, sessions }) =>
        sessions
          .filter(
            ({ name }) =>
              given.has(name) && state.work?.[name]?.items.includes(itemOf(address)!) !== true,
          )
          .map(({ name }) => name),
      ),
    nextTask: async (address) => `${address}/task-${(state.tasks ?? 0) + 1}`,
    joinSession: async ({ address, conversation, harness }) => {
      const parent = roleAt(roleOf(address));
      if (isOneOff(address) && !roleAt(address)) {
        const base = oneOffBase(parent.base, splitAddress(address).oneOff!);
        state.roles.push({ ...parent, address, base, sessions: [] });
        state.tasks = (state.tasks ?? 0) + 1;
      }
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
        if (harness === "pi-roam") {
          // The server connects it to the wake service.
          member.frontend = { conversation, cwd: state.root, pid: 1, startTime: "1" };
        }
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
    setLead: async (roles, harness) =>
      roles.map((address) => {
        const { sessions } = roleAt(address);
        const { harness: previousHarness, name: previous } = sessions[0]!;
        const at = sessions.findIndex((member) => member.harness === harness);
        sessions.unshift(...sessions.splice(at, 1));
        state.revision++;
        return { address, harness, lead: sessions[0]!.name, previous, previousHarness };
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
    sendAsCaller: async (message) => {
      state.tasked?.(message);
    },
    messageClosed: async (id) => state.closed?.has(id) === true,
    removeStopped: async ({ name }) => {
      for (const role of state.roles) {
        role.sessions = role.sessions.filter((member) => member.name !== name);
      }
      state.roles = state.roles.filter(
        ({ address, sessions }) => !isOneOff(address) || sessions.length > 0,
      );
    },
    wakeSession: async () => undefined,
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
