// The Pi extension as Pi loads it, with this process standing in for Pi: each session start starts
// the built CLI's `wake stream`, a wake reaches the session as a user message, `/new` keeps the
// role session and a fork does not.
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire, registerHooks } from "node:module";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import coordinationKit from "../../../extensions/pi.ts";
import { CLI, FAST_POLLS } from "../lib/adapter.ts";
import { workspaces } from "../lib/cases.ts";
import type { Workspace } from "../lib/workspace.ts";

const FIRST = "01900000-0000-7000-8000-0000000000a1";
const SECOND = "01900000-0000-7000-8000-0000000000a2";
const FORK = "01900000-0000-7000-8000-0000000000a3";
const WAIT = { interval: 50, timeout: 20_000 };

type Handler = (...args: unknown[]) => void;

/** One session's extension instance, as Pi creates one per session. */
class Pi {
  readonly handlers = new Map<string, Handler>();
  readonly sent: { text: string; options: unknown }[] = [];
  private readonly ws: Workspace;
  private readonly id: string;

  constructor(ws: Workspace, id: string) {
    this.ws = ws;
    this.id = id;
    coordinationKit(this as never);
  }

  on(event: string, handler: Handler): void {
    this.handlers.set(event, handler);
  }

  sendUserMessage(text: string, options: unknown): void {
    this.sent.push({ options, text });
  }

  /** Pi gives no previous session file after `/new` from a session without a turn. */
  start(reason: string): void {
    const ctx = {
      cwd: this.ws.coordinator,
      sessionManager: { getSessionId: () => this.id },
    };
    this.handlers.get("session_start")!({ reason }, ctx);
  }

  shutdown(): void {
    this.handlers.get("session_shutdown")!();
  }
}

function cli(ws: Workspace, args: string[], env: Record<string, string> = {}): unknown {
  const out = execFileSync(process.execPath, [CLI, "--format=json", ...args], {
    cwd: ws.coordinator,
    encoding: "utf8",
    env: { ...ws.baseEnv(), COORDINATION_KIT_ROOT: ws.coordinator, ...env },
  });
  return out === "" ? null : JSON.parse(out);
}

function session(ws: Workspace, address: string): Record<string, unknown> {
  const list = cli(ws, ["session", "list"]) as {
    roles: { address: string; sessions: Record<string, unknown>[] }[];
  };
  return list.roles.find((role) => role.address === address)!.sessions[0]!;
}

describe("Pi extension", () => {
  const workspace = workspaces();
  const sessions: Pi[] = [];
  afterEach(() => {
    for (const pi of sessions.splice(0)) pi.shutdown();
  });

  it("relays wakes and follows /new but not a fork", async () => {
    const ws = workspace();
    vi.stubEnv("COORDINATION_KIT_ROOT", ws.coordinator);
    vi.stubEnv("NODE_OPTIONS", FAST_POLLS);
    const address = `${ws.game}/tech`;
    cli(ws, ["session", "join", address, "--harness", "pi", "--conversation", FIRST]);
    const first = new Pi(ws, FIRST);
    sessions.push(first);
    first.start("startup");
    const proof = {
      conversation: FIRST,
      // The Pi process's own directory, which the launch sets to the checkout.
      cwd: realpathSync(process.cwd()),
      pid: process.pid,
      startTime: expect.stringMatching(/^\d+$/u),
    };
    await vi.waitFor(() => expect(session(ws, address).frontend).toEqual(proof), WAIT);

    const text =
      "Coordination Kit notice: 1 message from coordination-kit/operator. " +
      `Run \`node ${CLI} --root ${ws.coordinator} msg list\`, act on ` +
      "requests within your authority and ask the user only for their decisions.";
    const wake = { options: { deliverAs: "steer" }, text };
    cli(ws, ["msg", "send", "--to", address, "--body", "one"]);
    await vi.waitFor(() => expect(first.sent).toEqual([wake]), WAIT);
    // Pi's bash tool commands carry PI_SESSION_ID.
    cli(ws, ["msg", "list"], { PI_SESSION_ID: FIRST });
    cli(ws, ["msg", "send", "--to", address, "--body", "two"]);
    await vi.waitFor(() => expect(first.sent).toEqual([wake, wake]), WAIT);

    first.shutdown();
    const renewed = new Pi(ws, SECOND);
    sessions.push(renewed);
    renewed.start("new");
    await vi.waitFor(
      () =>
        expect(session(ws, address)).toMatchObject({
          clearedFrom: [FIRST],
          conversation: SECOND,
          frontend: { ...proof, conversation: SECOND },
        }),
      WAIT,
    );

    renewed.shutdown();
    const fork = new Pi(ws, FORK);
    sessions.push(fork);
    fork.start("fork");
    await vi.waitFor(
      () => expect(session(ws, address)).toMatchObject({ conversation: SECOND, frontend: null }),
      WAIT,
    );
  });
});

const MAX_REQUEST = 64 * 1024;

type Converse = (connection: Socket, answer: (line: string) => Promise<object>) => void;

const PEER_NAMES = [
  "ArchivedList",
  "contribute",
  "idOf",
  "SelectionList",
  "sessionOf",
  "untilAborted",
  "withTicks",
  "Workspace",
  "Project",
  "ThisDevice",
  "SessionModels",
  "makeWorkspace",
  "OneThing",
  "People",
  "ServerRuntime",
  "Things",
  "ThingsList",
  "withAbortSignal",
  "makeThing",
  "nearestDefaults",
  "SessionControl",
  "SessionDefaultsKind",
  "SessionWorkspace",
] as const;

const dataModule = (source: string): string => `data:text/javascript,${encodeURIComponent(source)}`;

const PEER_STUB = dataModule(`
export const admin = "admin";
export const viewer = "viewer";
export const ModelChoice = { kind: "model" };
export const ModelChoiceOrNull = { kind: "model-or-null" };
export const WorkspaceId = { kind: "string" };
export const AgentKind = { contract: "AgentKind.contract" };
export function obj(fields) { return { kind: "object", fields }; }
export function str() { return { kind: "string" }; }
export function nul() { return { kind: "null" }; }
export function method(input, output) { return { input, output }; }
export function checkValue(schema, value) {
  if (schema?.kind === "string") return typeof value === "string" ? undefined : "expected a string";
  return undefined;
}
export const plugin = (name) => ({
  name,
  id: (part) => name + "." + part,
  selection: (part) => ({ name: part }),
  messages: (catalog) => ({ message: (key) => catalog.en[key] }),
  thing: (kind, config) => ({ name: kind, contract: kind + "-contract", ...config }),
  thingValue: (kind, name, config) => ({ kind, name, ...config }),
});
export function reportError(...args) {
  const key = Symbol.for("coordination-kit.pi-extension.relayReports");
  const reports = Reflect.get(globalThis, key) ?? [];
  reports.push(args);
  Reflect.set(globalThis, key, reports);
}
export function withCancel(context) {
  const controller = new AbortController();
  const parent = context.abortSignal;
  return {
    context: {
      ...context,
      abortSignal: parent === undefined ? controller.signal : AbortSignal.any([parent, controller.signal]),
    },
    cancel: (reason) => controller.abort(reason),
  };
}
export function awaitWithContext(promise, context) {
  const signal = context.abortSignal;
  if (signal === undefined) return promise;
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then((value) => {
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    }, (error) => {
      signal.removeEventListener("abort", onAbort);
      reject(error);
    });
  });
}
export function sleep(ms, context) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    context.abortSignal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}
export async function until(source, done, context) {
  const watch = await source.watch(context);
  try {
    if (done(watch.value)) return watch.value;
    return await new Promise((resolve, reject) => {
      watch.closed.then(() => reject(new Error("synthetic watch ended")));
      watch.start(async (call) => {
        if (call.kind === "value" && done(call.value)) resolve(call.value);
      });
    });
  } finally {
    await watch.stop();
  }
}
${PEER_NAMES.map((name) => `export function ${name}() {}`).join("\n")}
`);

const SOCKET_CONTRACT_STUB = dataModule(`
export const CoordinationRootKind = { contract: "root-contract", name: "root" };
export const CoordinationRootName = "Coordination Kit root";
export function readCoordinationRoot() { throw new Error("metadata is absent"); }
export function sameCoordinationRootModel() {}
export function validateCoordinationRootShape(value) {
  if (!value || typeof value.workspaceRoot !== "string" || value.workspaceRoot === "" || !("model" in value)) {
    throw new Error("invalid Coordination Kit root metadata");
  }
  return { workspaceRoot: value.workspaceRoot, model: value.model };
}
export function validateCoordinationRoot(value) { return validateCoordinationRootShape(value); }
`);
const SOCKET_CURRENT_WATCH_STUB = dataModule(`
export function readCompleteList() { throw new Error("list reads are unavailable in framing tests"); }
export function withCurrentWatch() { throw new Error("current watches are unavailable in framing tests"); }
export function withLiveReference() { throw new Error("live references are unavailable in framing tests"); }
`);

/** Load the real socket source without installing the peer that the contract container lacks. */
function loadConverse(): Converse {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("@earendil-works/pi-roam/")) {
        return { shortCircuit: true, url: PEER_STUB };
      }
      if (
        specifier === "./contract.ts" &&
        context.parentURL?.endsWith("/extensions/pi-roam/socket.ts")
      ) {
        return { shortCircuit: true, url: SOCKET_CONTRACT_STUB };
      }
      if (
        specifier === "./currentWatch.ts" &&
        context.parentURL?.endsWith("/extensions/pi-roam/socket.ts")
      ) {
        return { shortCircuit: true, url: SOCKET_CURRENT_WATCH_STUB };
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    const load = createRequire(import.meta.url);
    const path = fileURLToPath(new URL("../../../extensions/pi-roam/socket.ts", import.meta.url));
    return (load(path) as { readonly converse: Converse }).converse;
  } finally {
    hooks.deregister();
  }
}

class Connection extends EventEmitter {
  readonly replies: string[] = [];
  paused = false;

  setEncoding(): this {
    return this;
  }

  setTimeout(): this {
    return this;
  }

  pause(): this {
    this.paused = true;
    return this;
  }

  end(chunk: string): this {
    this.replies.push(chunk);
    return this;
  }

  destroy(): this {
    return this;
  }
}

async function reply(connection: Connection): Promise<Record<string, unknown>> {
  await vi.waitFor(() => expect(connection.replies).toHaveLength(1), WAIT);
  return JSON.parse(connection.replies[0]!) as Record<string, unknown>;
}

describe("Pi Roam socket requests", () => {
  let converse: Converse;
  beforeEach(() => {
    // Suite evaluation has already instantiated the operation module with its own peers.
    converse = loadConverse();
  });

  it("rejects a newline in the chunk that crosses the limit", async () => {
    const connection = new Connection();
    const answer = vi.fn(async (line: string) => ({ ok: true, size: line.length }));
    converse(connection as unknown as Socket, answer);

    connection.emit("data", "x".repeat(MAX_REQUEST));
    expect(answer).not.toHaveBeenCalled();
    expect(connection.replies).toEqual([]);
    connection.emit("data", "x\n");

    expect(await reply(connection)).toEqual({ error: "the request is too long", ok: false });
    expect(answer).not.toHaveBeenCalled();
    expect(connection.paused).toBe(true);
  });

  it("accepts a newline at the exact boundary", async () => {
    const connection = new Connection();
    const answer = vi.fn(async (line: string) => ({ ok: true, size: line.length }));
    const line = "x".repeat(MAX_REQUEST);
    converse(connection as unknown as Socket, answer);

    connection.emit("data", `${line}\n`);

    expect(answer).toHaveBeenCalledTimes(1);
    expect(answer).toHaveBeenCalledWith(line);
    expect(await reply(connection)).toEqual({ ok: true, size: MAX_REQUEST });
  });

  it("rejects an oversized unterminated request", async () => {
    const connection = new Connection();
    const answer = vi.fn(async (line: string) => ({ ok: true, size: line.length }));
    converse(connection as unknown as Socket, answer);

    connection.emit("data", "x".repeat(MAX_REQUEST + 1));

    expect(await reply(connection)).toEqual({ error: "the request is too long", ok: false });
    expect(answer).not.toHaveBeenCalled();
    expect(connection.paused).toBe(true);
  });
});

const RELAY_ROWS_KEY = "coordination-kit.pi-extension.relayRows";
const RELAY_ROWS = Symbol.for(RELAY_ROWS_KEY);
const RELAY_METADATA_KEY = "coordination-kit.pi-extension.relayMetadata";
const RELAY_METADATA = Symbol.for(RELAY_METADATA_KEY);
const RELAY_REGISTRY_KEY = "coordination-kit.pi-extension.relayRegistry";
const RELAY_REGISTRY = Symbol.for(RELAY_REGISTRY_KEY);
const RELAY_REPORTS_KEY = "coordination-kit.pi-extension.relayReports";
const RELAY_REPORTS = Symbol.for(RELAY_REPORTS_KEY);
const MACHINE = "synthetic-machine";
const RELAY_SOCKET_STUB = dataModule(`
export const Agents = {};
export const liveRows = async () => Reflect.get(globalThis, Symbol.for("${RELAY_ROWS_KEY}"));
`);
const CHORD_STUB = dataModule(`export function pluginFile() { return ""; }`);
const RELAY_CURRENT_WATCH_STUB = dataModule(`
export {
  CurrentWatchTimeoutError,
  readCompleteList,
  withCurrentValue,
  withCurrentWatch,
  withLiveReference,
} from ${JSON.stringify(new URL("../../../extensions/pi-roam/currentWatch.ts", import.meta.url).href)};
`);
const RELAY_CONTRACT_STUB = dataModule(`
export const CoordinationRootName = "Coordination Kit root";
export async function readCoordinationRoot(_ctx, session) {
  const metadata = Reflect.get(globalThis, Symbol.for("${RELAY_METADATA_KEY}")) ?? new Map();
  if (!metadata.has(session)) throw new Error("Coordination Kit root metadata is absent");
  const value = metadata.get(session);
  if (value instanceof Error) throw value;
  if (value === undefined) throw new Error("empty Coordination Kit root metadata list");
  return value;
}
export function validateCoordinationRootShape(value) {
  if (!value || typeof value.workspaceRoot !== "string" || value.workspaceRoot === "" || !("model" in value)) {
    throw new Error("invalid Coordination Kit root metadata");
  }
  return { workspaceRoot: value.workspaceRoot, model: value.model };
}
export function sameCoordinationRootModel(left, right) {
  if (left === null || right === null) return left === right;
  return left.provider === right.provider && left.model === right.model &&
    left.thinking === right.thinking;
}
`);
const RELAY_ROOT_STUB = dataModule(`
export { CALLER_VARIABLES, isRoot, rootCli, workspaceRoot } from ${JSON.stringify(new URL("../../../extensions/pi-roam/root.ts", import.meta.url).href)};
export function hasSession(root, sessions) {
  const key = Symbol.for("${RELAY_REGISTRY_KEY}");
  const state = Reflect.get(globalThis, key) ?? { calls: [], confirm: () => true };
  Reflect.set(globalThis, key, state);
  state.calls.push([root, [...sessions]]);
  return state.confirm(root, sessions);
}
`);

type FindSessions = (
  known: ReadonlySet<string>,
  host: unknown,
  ctx: unknown,
  failures?: Map<string, string>,
  timeoutMs?: number,
) => Promise<{ live: Set<string>; roots: Map<string, string[]> }>;

type RelayChildEnv = (root: string, session?: string) => NodeJS.ProcessEnv;
type Location = { machine: string; folder: string } | null;
type ControlledLocation = Location | Error;
type ControlledAgent = Record<string, unknown> | Error;
type Model = { provider: string; model: string; thinking: string };

const MODEL: Model = {
  model: "synthetic-model",
  provider: "synthetic-provider",
  thinking: "medium",
};
const OTHER_MODEL: Model = { ...MODEL, thinking: "high" };

interface RelayModule {
  readonly findSessions: FindSessions;
  readonly relayChildEnv: RelayChildEnv;
}

/** Load the real relay and workspace-root lookup, with its Pi Roam peers stubbed. */
function loadRelay(): RelayModule {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("@earendil-works/pi-roam/")) {
        return { shortCircuit: true, url: PEER_STUB };
      }
      if (specifier === "@earendil-works/chord/plugins") {
        return { shortCircuit: true, url: CHORD_STUB };
      }
      if (context.parentURL?.endsWith("/extensions/pi-roam/relay.ts")) {
        if (specifier === "./socket.ts") {
          return { shortCircuit: true, url: RELAY_SOCKET_STUB };
        }
        if (specifier === "./contract.ts") {
          return { shortCircuit: true, url: RELAY_CONTRACT_STUB };
        }
        if (specifier === "./currentWatch.ts") {
          return { shortCircuit: true, url: RELAY_CURRENT_WATCH_STUB };
        }
        if (specifier === "./root.ts") {
          return { shortCircuit: true, url: RELAY_ROOT_STUB };
        }
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    const load = createRequire(import.meta.url);
    const folder = new URL("../../../extensions/pi-roam/", import.meta.url);
    for (const name of ["relay.ts", "contract.ts", "currentWatch.ts", "plugin.ts"]) {
      delete load.cache[fileURLToPath(new URL(name, folder))];
    }
    const path = fileURLToPath(new URL("relay.ts", folder));
    return load(path) as RelayModule;
  } finally {
    hooks.deregister();
  }
}

function loadFindSessions(): FindSessions {
  return loadRelay().findSessions;
}

function relayHost(
  locations: ReadonlyMap<string, ControlledLocation>,
  agents: ReadonlyMap<string, ControlledAgent> = new Map(),
) {
  const server = {
    get: async (_token: unknown, params: Record<string, unknown>) => {
      if ("kind" in params) {
        return { thing: { value: MACHINE } };
      }
      const id = String(params.thing);
      if (agents.has(id)) {
        const agent = agents.get(id)!;
        if (agent instanceof Error) {
          throw agent;
        }
        return agent;
      }
      const location = locations.get(id);
      if (location === undefined) {
        throw new Error(`AgentKind is absent for ${id}`);
      }
      if (location instanceof Error) {
        throw location;
      }
      // Current relay reads a live AgentKind before metadata, so fallback needs that full shape.
      return metadataAgent(location);
    },
  };
  return {
    root: (callback: (server: unknown) => Promise<unknown>) => callback(server),
  };
}

function watched<T>(value: T): OpWatch<T> {
  return new OpWatch(value);
}

function metadataAgent(
  location: Location,
  options: {
    main?: string | null;
    model?: Model | null;
    own?: Model | null;
    reported?: Model | null;
    report?: boolean;
  } = {},
): ControlledAgent {
  const model = options.model === undefined ? MODEL : options.model;
  const main = options.main === undefined ? "1" : options.main;
  const reported = options.reported === undefined ? model : options.reported;
  return {
    conversations: watched({
      rows:
        main === null || options.report === false ? [] : [{ conversation: main, model: reported }],
      moreAfter: false,
    }),
    location: watched(location),
    main: watched(main),
    model: watched(model),
    state: watched({ kind: "live" }),
    settings: watched({
      rows:
        main === null || options.own === undefined
          ? []
          : [{ conversation: main, model: options.own }],
      moreAfter: false,
    }),
  };
}

function setMetadata(entries: [string, unknown][]): void {
  Reflect.set(globalThis, RELAY_METADATA, new Map(entries));
}

interface RegistryState {
  readonly calls: [string, string[]][];
  readonly confirm: (root: string, sessions: readonly string[]) => boolean;
}

function registryState(): RegistryState {
  const current = Reflect.get(globalThis, RELAY_REGISTRY) as RegistryState | undefined;
  if (current !== undefined) {
    return current;
  }
  const state: RegistryState = { calls: [], confirm: () => true };
  Reflect.set(globalThis, RELAY_REGISTRY, state);
  return state;
}

function confirmRegistry(
  confirm: (root: string, sessions: readonly string[]) => boolean,
): RegistryState {
  const state: RegistryState = { calls: [], confirm };
  Reflect.set(globalThis, RELAY_REGISTRY, state);
  return state;
}

function reports(): unknown[][] {
  const current = Reflect.get(globalThis, RELAY_REPORTS) as unknown[][] | undefined;
  if (current !== undefined) {
    return current;
  }
  const made: unknown[][] = [];
  Reflect.set(globalThis, RELAY_REPORTS, made);
  return made;
}

function makeRoot(base: string, name: string) {
  const root = join(base, name);
  const location = join(root, "location");
  mkdirSync(location, { recursive: true });
  writeFileSync(join(root, "coordination-kit.json"), "{}\n");
  return { location, root };
}

function malformedWorkspace(folder: string): void {
  mkdirSync(join(folder, ".coordination-kit"), { recursive: true });
  writeFileSync(join(folder, ".coordination-kit", "workspace.json"), "{");
}

describe("Pi Roam relay roots", () => {
  const findSessions = loadFindSessions();
  const relayChildEnv = loadRelay().relayChildEnv;
  const directories: string[] = [];

  afterEach(() => {
    for (const path of directories.splice(0)) {
      rmSync(path, { force: true, recursive: true });
    }
    Reflect.set(globalThis, RELAY_ROWS, []);
    Reflect.set(globalThis, RELAY_METADATA, new Map());
    Reflect.set(globalThis, RELAY_REGISTRY, undefined);
    Reflect.set(globalThis, RELAY_REPORTS, []);
    vi.unstubAllEnvs();
  });

  const temporaryFolder = (): string => {
    const path = mkdtempSync(join(tmpdir(), "ck-pi-relay-"));
    directories.push(path);
    return path;
  };

  const findWithAgents = (
    agents: ReadonlyMap<string, ControlledAgent>,
    locations: ReadonlyMap<string, ControlledLocation>,
    options: {
      failures?: Map<string, string>;
      known?: ReadonlySet<string>;
      timeoutMs?: number;
    } = {},
    ...sessions: string[]
  ) => {
    registryState();
    reports();
    Reflect.set(
      globalThis,
      RELAY_ROWS,
      sessions.map((session) => ({ parent: session, row: session })),
    );
    return findSessions(
      options.known ?? new Set<string>(),
      relayHost(locations, agents),
      {},
      options.failures ?? new Map(),
      options.timeoutMs ?? 100,
    );
  };

  const find = (locations: ReadonlyMap<string, ControlledLocation>, ...sessions: string[]) =>
    findWithAgents(new Map<string, ControlledAgent>(), locations, {}, ...sessions);

  const enabled = (root: string) => ({ workspaceRoot: realpathSync(root), model: null });
  const pending = (root: string) => ({ workspaceRoot: realpathSync(root), model: MODEL });
  type RelayList = {
    rows: { conversation: string; model: Model | null }[];
    moreAfter: boolean;
  };
  type RelayWatchAgent = {
    main: OpWatch<string | null>;
    model: OpWatch<Model | null>;
    state: OpWatch<OperationRefState>;
    settings: OpWatch<RelayList>;
    conversations: OpWatch<RelayList>;
  };
  const watchParts = (agent: ControlledAgent): RelayWatchAgent =>
    agent as unknown as RelayWatchAgent;
  const pendingMain = (folder: string) => {
    const agent = metadataAgent({ machine: MACHINE, folder });
    const parts = watchParts(agent);
    parts.main.firstCall = { kind: "value", value: null, retired: false };
    let markStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    parts.main.afterFirst = () => markStarted();
    return { agent, parts, started };
  };
  const trackFinding = (finding: ReturnType<typeof findWithAgents>) => {
    let settled = false;
    void finding.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    return () => settled;
  };
  const expectPartsClosed = (parts: RelayWatchAgent): void => {
    for (const watch of [
      parts.main,
      parts.model,
      parts.state,
      parts.settings,
      parts.conversations,
    ]) {
      expect(watch.active).toBe(0);
    }
  };

  it("reports an AgentKind read failure without starting a relay", async () => {
    const locations = new Map<string, ControlledLocation>([[FIRST, new Error("removed")]]);
    const { live, roots } = await find(locations, FIRST);
    expect([...live]).toEqual([FIRST]);
    expect(roots.size).toBe(0);
    expect(reports()).toHaveLength(1);
    expect(registryState().calls).toEqual([]);
  });

  it.each(["direct", "symlink", "remote", "absent", "dangling", "malformed"] as const)(
    "refuses %s location-only roots even with registry confirmation",
    async (mode) => {
      const base = temporaryFolder();
      const root = makeRoot(base, "root");
      let folder = root.location;
      if (mode === "symlink") {
        const alias = join(base, "alias");
        symlinkSync(root.root, alias, "dir");
        folder = join(alias, "location");
      } else if (mode === "absent") {
        folder = join(base, "absent");
        mkdirSync(folder);
      } else if (mode === "dangling") {
        folder = join(base, "dangling");
        mkdirSync(folder);
        symlinkSync("missing-config", join(folder, "coordination-kit.json"));
      } else if (mode === "malformed") {
        folder = join(base, "malformed");
        malformedWorkspace(folder);
      }
      const locations = new Map<string, ControlledLocation>([
        [FIRST, { machine: mode === "remote" ? "remote-machine" : MACHINE, folder }],
      ]);
      const registry = confirmRegistry(() => true);
      const known = new Set([FIRST]);

      const { roots } = await findWithAgents(
        new Map<string, ControlledAgent>(),
        locations,
        { known },
        FIRST,
      );

      expect(roots.size).toBe(0);
      expect(reports()).toHaveLength(1);
      expect(reports()[0]![1]).toMatchObject({
        message: "Coordination Kit root metadata is absent",
      });
      expect(registry.calls).toEqual([]);
    },
  );

  // Visible rows are caller-filtered and cannot prove that a hidden second root is absent.
  // These cases assert fail-closed behaviour only, not complete metadata uniqueness.
  it.each([
    ["empty", new Error("empty metadata list")],
    ["filtered-unknown", new Error("filtered metadata list is unknown")],
    ["stale", new Error("stale metadata list")],
    ["failed", new Error("failed metadata list")],
    ["malformed", new Error("invalid Coordination Kit root metadata")],
    ["duplicate-visible", new Error("duplicate visible root metadata")],
  ] as const)("refuses %s metadata without location fallback", async (_kind, error) => {
    const root = makeRoot(temporaryFolder(), "root");
    setMetadata([[FIRST, error]]);
    const locations = new Map<string, ControlledLocation>([
      [FIRST, { machine: MACHINE, folder: root.location }],
    ]);
    const registry = confirmRegistry(() => true);

    const { roots } = await find(locations, FIRST);

    expect(roots.size).toBe(0);
    expect(reports()).toHaveLength(1);
    expect(reports()[0]![1]).toBe(error);
    expect(registry.calls).toEqual([]);
  });

  it("selects two visible authoritative roots without proving hidden-root uniqueness", async () => {
    const base = temporaryFolder();
    const one = makeRoot(base, "one");
    const two = makeRoot(base, "two");
    const elsewhere = makeRoot(base, "elsewhere");
    setMetadata([
      [FIRST, enabled(one.root)],
      [SECOND, enabled(two.root)],
    ]);
    const agents = new Map<string, ControlledAgent>([
      [FIRST, metadataAgent({ machine: MACHINE, folder: elsewhere.location })],
      [SECOND, metadataAgent({ machine: MACHINE, folder: elsewhere.location })],
    ]);
    vi.stubEnv("COORDINATION_KIT_ROOT", elsewhere.root);

    const { roots } = await findWithAgents(agents, new Map(), {}, FIRST, SECOND);

    expect([...roots]).toEqual([
      [realpathSync(one.root), [FIRST]],
      [realpathSync(two.root), [SECOND]],
    ]);
    expect(registryState().calls).toEqual([]);
    expect(reports()).toEqual([]);
  });

  it("does not read malformed or remote location state when metadata is valid", async () => {
    const base = temporaryFolder();
    const root = makeRoot(base, "root");
    const malformed = join(base, "malformed");
    malformedWorkspace(malformed);
    setMetadata([[FIRST, enabled(root.root)]]);
    const agents = new Map<string, ControlledAgent>([
      [FIRST, metadataAgent({ machine: "remote-machine", folder: malformed })],
    ]);

    const { roots } = await findWithAgents(agents, new Map(), {}, FIRST);

    expect([...roots]).toEqual([[realpathSync(root.root), [FIRST]]]);
    expect(registryState().calls).toEqual([]);
    expect(reports()).toEqual([]);
  });

  it("gives pending sessions with null or matching desired models no relay", async () => {
    const base = temporaryFolder();
    const root = makeRoot(base, "root");
    const location = makeRoot(base, "location");
    setMetadata([
      [FIRST, pending(root.root)],
      [SECOND, pending(root.root)],
    ]);
    const agents = new Map<string, ControlledAgent>([
      [FIRST, metadataAgent({ machine: MACHINE, folder: location.location }, { model: null })],
      [SECOND, metadataAgent({ machine: MACHINE, folder: location.location })],
    ]);

    const { roots } = await findWithAgents(agents, new Map(), {}, FIRST, SECOND);

    expect(roots.size).toBe(0);
    expect(registryState().calls).toEqual([]);
    expect(reports()).toEqual([]);
  });

  it("rejects pending metadata whose complete model differs from AgentKind", async () => {
    const root = makeRoot(temporaryFolder(), "root");
    setMetadata([[FIRST, { workspaceRoot: realpathSync(root.root), model: OTHER_MODEL }]]);
    const agents = new Map<string, ControlledAgent>([
      [FIRST, metadataAgent({ machine: MACHINE, folder: root.location })],
    ]);

    const { roots } = await findWithAgents(agents, new Map(), {}, FIRST);

    expect(roots.size).toBe(0);
    expect(registryState().calls).toEqual([]);
    expect(reports()).toHaveLength(1);
    expect(reports()[0]![1]).toMatchObject({
      message: "Coordination Kit root model does not match AgentKind",
    });
  });

  it("rejects enabled metadata when desired and worker-reported models differ", async () => {
    const root = makeRoot(temporaryFolder(), "root");
    setMetadata([[FIRST, enabled(root.root)]]);
    const agents = new Map<string, ControlledAgent>([
      [
        FIRST,
        metadataAgent({ machine: MACHINE, folder: root.location }, { reported: OTHER_MODEL }),
      ],
    ]);

    const { roots } = await findWithAgents(agents, new Map(), {}, FIRST);

    expect(roots.size).toBe(0);
    expect(registryState().calls).toEqual([]);
    expect(reports()).toHaveLength(1);
    expect(reports()[0]![1]).toMatchObject({
      message: "AgentKind/SessionSettings models differ",
    });
  });

  it("refuses enabled metadata for null or missing desired and reported models", async () => {
    const base = temporaryFolder();
    const one = makeRoot(base, "one");
    const two = makeRoot(base, "two");
    const legacy = makeRoot(base, "legacy");
    setMetadata([
      [FIRST, enabled(one.root)],
      [SECOND, enabled(two.root)],
      [FORK, enabled(two.root)],
    ]);
    const location = { machine: MACHINE, folder: legacy.location };
    const agents = new Map<string, ControlledAgent>([
      [FIRST, metadataAgent(location, { model: null, reported: MODEL })],
      [SECOND, metadataAgent(location, { reported: null })],
      [FORK, metadataAgent(location, { report: false })],
    ]);

    const { roots } = await findWithAgents(agents, new Map(), {}, FIRST, SECOND, FORK);

    expect(roots.size).toBe(0);
    expect(registryState().calls).toEqual([]);
    expect(reports()).toHaveLength(3);
    expect(reports().map((report) => report[1])).toEqual([
      expect.objectContaining({ message: "AgentKind/SessionSettings models must be non-null" }),
      expect.objectContaining({ message: "AgentKind/SessionSettings models must be non-null" }),
      expect.objectContaining({ message: "AgentKind/SessionSettings model is not ready" }),
    ]);
  });

  it("awaits the main model watch instead of polling for creation", async () => {
    const root = makeRoot(temporaryFolder(), "root");
    setMetadata([[FIRST, enabled(root.root)]]);
    const { agent, parts, started } = pendingMain(root.location);
    const finding = findWithAgents(new Map([[FIRST, agent]]), new Map(), {}, FIRST);
    const settled = trackFinding(finding);
    await started;

    // The retained value is already non-null, but the first listener value is null.
    expect(parts.main.value).toBe("1");
    expect(parts.main.acquisitions).toBe(1);
    expect(parts.main.active).toBe(1);
    expect(settled()).toBe(false);
    const handle = [...parts.main.handles][0]!;
    parts.main.publish({ kind: "value", value: null, retired: false });
    parts.main.publish({ kind: "value", value: null, retired: false });
    await Promise.resolve();
    expect(parts.main.acquisitions).toBe(1);
    expect(parts.main.active).toBe(1);
    expect([...parts.main.handles]).toEqual([handle]);
    expect(settled()).toBe(false);

    parts.main.publish({ kind: "value", value: "1", retired: false });
    const { roots } = await finding;
    expect([...roots]).toEqual([[realpathSync(root.root), [FIRST]]]);
    expect(reports()).toEqual([]);
    expect(parts.main.acquisitions).toBe(1);
    expect(parts.main.stops).toBe(1);
    for (const watch of [parts.model, parts.state, parts.settings, parts.conversations]) {
      expect(watch.stops).toBeGreaterThan(0);
    }
    expectPartsClosed(parts);
  });

  it.each(["failed", "retired", "closed"] as const)(
    "refuses a %s main outcome after an initial null without reopening or leaking watches",
    async (mode) => {
      const root = makeRoot(temporaryFolder(), "root");
      setMetadata([[FIRST, enabled(root.root)]]);
      const { agent, parts, started } = pendingMain(root.location);
      const finding = findWithAgents(new Map([[FIRST, agent]]), new Map(), {}, FIRST);
      const settled = trackFinding(finding);
      await started;
      expect(settled()).toBe(false);
      const handle = [...parts.main.handles][0]!;
      const cause = new Error(`main ${mode}`);
      if (mode === "failed") {
        parts.main.publish({ kind: "failed", error: cause, retired: false });
      } else if (mode === "retired") {
        parts.main.publish({ kind: "value", value: "1", retired: true });
      } else {
        handle.finish({ kind: "ended" });
      }

      const { roots } = await finding;
      expect(roots.size).toBe(0);
      expect(reports()).toHaveLength(1);
      if (mode === "failed") {
        const reported = reports()[0]?.[1];
        expect(reported).toBeInstanceOf(Error);
        expect((reported as Error).cause).toBe(cause);
      }
      expect(parts.main.acquisitions).toBe(1);
      expect(parts.main.stops).toBe(1);
      expect(parts.settings.acquisitions).toBe(0);
      expect(parts.conversations.acquisitions).toBe(0);
      expectPartsClosed(parts);
    },
  );

  it("refuses main invalidation immediately after readiness on the same handle", async () => {
    const root = makeRoot(temporaryFolder(), "root");
    setMetadata([[FIRST, enabled(root.root)]]);
    const { agent, parts, started } = pendingMain(root.location);
    const finding = findWithAgents(new Map([[FIRST, agent]]), new Map(), {}, FIRST);
    const settled = trackFinding(finding);
    await started;
    expect(settled()).toBe(false);

    // Both publications reach the same handle before promise continuations run.
    parts.main.publish({ kind: "value", value: "1", retired: false });
    parts.main.publish({ kind: "value", value: "2", retired: false });
    const { roots } = await finding;
    expect(roots.size).toBe(0);
    expect(reports()).toHaveLength(1);
    const reported = reports()[0]?.[1];
    expect(reported).toBeInstanceOf(Error);
    expect((reported as Error).message).toContain("changed");
    expect(parts.main.acquisitions).toBe(1);
    expect(parts.main.stops).toBe(1);
    expect(parts.settings.acquisitions).toBe(0);
    expect(parts.conversations.acquisitions).toBe(0);
    expectPartsClosed(parts);
  });

  it.each(["failed", "retired", "closed"] as const)(
    "refuses a %s conversations call after a retained match and closes both lists",
    async (mode) => {
      const root = makeRoot(temporaryFolder(), "root");
      setMetadata([[FIRST, enabled(root.root)]]);
      const agent = metadataAgent({ machine: MACHINE, folder: root.location });
      const parts = watchParts(agent);
      parts.model.holdFirst = true;
      const finding = findWithAgents(
        new Map([[FIRST, agent]]),
        new Map(),
        { timeoutMs: 100 },
        FIRST,
      );
      await vi.waitFor(() => {
        expect(parts.settings.active).toBe(1);
        expect(parts.conversations.active).toBe(1);
        expect(parts.model.pendingStarts.size).toBe(1);
      }, WAIT);
      const cause = new Error(`conversations ${mode}`);
      if (mode === "failed") {
        parts.conversations.publish({ kind: "failed", error: cause, retired: false });
      }
      if (mode === "retired") {
        parts.conversations.publish({
          kind: "value",
          value: { rows: [{ conversation: "1", model: MODEL }], moreAfter: false },
          retired: true,
        });
      }
      if (mode === "closed") {
        [...parts.conversations.handles][0]!.finish({ kind: "failed", error: cause });
      }

      const { roots } = await finding;
      expect(roots.size).toBe(0);
      expect(reports()).toHaveLength(1);
      expect(parts.settings.active).toBe(0);
      expect(parts.conversations.active).toBe(0);
      expect(parts.model.active).toBe(0);
      expect(parts.model.pendingStarts.size).toBe(0);
    },
  );

  it("refuses a model change during comparison and closes every watch", async () => {
    const root = makeRoot(temporaryFolder(), "root");
    setMetadata([[FIRST, enabled(root.root)]]);
    const agent = metadataAgent({ machine: MACHINE, folder: root.location });
    const parts = watchParts(agent);
    parts.settings.value = { rows: [{ conversation: "1", model: null }], moreAfter: false };
    parts.conversations.value = {
      rows: [
        {
          conversation: "1",
          get model(): Model {
            parts.model.publish({ kind: "value", value: OTHER_MODEL, retired: false });
            return MODEL;
          },
        },
      ],
      moreAfter: false,
    };

    const { roots } = await findWithAgents(new Map([[FIRST, agent]]), new Map(), {}, FIRST);
    expect(roots.size).toBe(0);
    expect(reports()).toHaveLength(1);
    expect(reports()[0]![1]).toMatchObject({
      message: expect.stringMatching(/stale|changed|current/u),
    });
    expect(parts.settings.active).toBe(0);
    expect(parts.conversations.active).toBe(0);
    expect(parts.model.active).toBe(0);
    expect(parts.state.active).toBe(0);
  });

  it("refuses an AgentKind reference ending and preserves its cause and cleanup", async () => {
    const root = makeRoot(temporaryFolder(), "root");
    setMetadata([[FIRST, enabled(root.root)]]);
    const agent = metadataAgent({ machine: MACHINE, folder: root.location });
    const parts = watchParts(agent);
    parts.model.holdFirst = true;
    const finding = findWithAgents(new Map([[FIRST, agent]]), new Map(), {}, FIRST);
    await vi.waitFor(() => {
      expect(parts.settings.active).toBe(1);
      expect(parts.conversations.active).toBe(1);
      expect(parts.model.pendingStarts.size).toBe(1);
    }, WAIT);
    const cause = new Error("agent reference ended");
    parts.state.publish({
      kind: "value",
      value: { kind: "ended", error: cause },
      retired: false,
    });

    const { roots } = await finding;
    expect(roots.size).toBe(0);
    expect(reports()).toHaveLength(1);
    expect(reports()[0]![1]).toBe(cause);
    expect(parts.settings.active).toBe(0);
    expect(parts.conversations.active).toBe(0);
    expect(parts.model.active).toBe(0);
    expect(parts.model.pendingStarts.size).toBe(0);
    expect(parts.state.active).toBe(0);
  });

  it("bounds a pending first acquisition, continues healthy roots and deduplicates later polls", async () => {
    const base = temporaryFolder();
    const firstRoot = makeRoot(base, "first");
    const secondRoot = makeRoot(base, "second");
    setMetadata([
      [FIRST, enabled(firstRoot.root)],
      [SECOND, enabled(secondRoot.root)],
    ]);
    const firstAgent = metadataAgent({ machine: MACHINE, folder: firstRoot.location });
    const secondAgent = metadataAgent({ machine: MACHINE, folder: secondRoot.location });
    const firstParts = watchParts(firstAgent);
    const secondParts = watchParts(secondAgent);
    const gate = operationGate();
    firstParts.main.openGate = gate.promise;
    const agents = new Map([
      [FIRST, firstAgent],
      [SECOND, secondAgent],
    ]);
    const failures = new Map<string, string>();
    const options = { failures, timeoutMs: 40 };

    const started = Date.now();
    const first = await findWithAgents(agents, new Map(), options, FIRST, SECOND);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect([...first.roots]).toEqual([[realpathSync(secondRoot.root), [SECOND]]]);
    expect(reports()).toHaveLength(1);
    expect(reports()[0]![1]).toMatchObject({
      name: "CurrentWatchTimeoutError",
      timeoutMs: 40,
    });

    const later = await findWithAgents(agents, new Map(), options, FIRST, SECOND);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect([...later.roots]).toEqual([[realpathSync(secondRoot.root), [SECOND]]]);
    expect(reports()).toHaveLength(1);

    // Both polls retry the gated open, so two late handles arrive and shared cleanup stops both.
    // This is not a claim that arbitrary underlying acquisition or host work is completely cancelled.
    gate.release();
    await vi.waitFor(() => expect(firstParts.main.stops).toBe(2), WAIT);
    expect(firstParts.main.acquisitions).toBe(2);
    expect([...first.roots]).toEqual([[realpathSync(secondRoot.root), [SECOND]]]);
    expect(secondParts.main.active).toBe(0);
    expect(secondParts.settings.active).toBe(0);
    expect(secondParts.conversations.active).toBe(0);
    expect(secondParts.model.active).toBe(0);
    expect(secondParts.state.active).toBe(0);
  });

  it("isolates and deduplicates a bad session, then reports it again after recovery", async () => {
    const base = temporaryFolder();
    const good = makeRoot(base, "good");
    const elsewhere = makeRoot(base, "elsewhere");
    const agents = new Map<string, ControlledAgent>([
      [FIRST, metadataAgent({ machine: MACHINE, folder: elsewhere.location })],
      [SECOND, metadataAgent({ machine: MACHINE, folder: elsewhere.location })],
    ]);
    const failures = new Map<string, string>();
    setMetadata([
      [FIRST, new Error("malformed metadata")],
      [SECOND, enabled(good.root)],
    ]);

    const first = await findWithAgents(agents, new Map(), { failures }, FIRST, SECOND);
    expect([...first.roots]).toEqual([[realpathSync(good.root), [SECOND]]]);
    expect(reports()).toHaveLength(1);

    await findWithAgents(agents, new Map(), { failures }, FIRST, SECOND);
    expect(reports()).toHaveLength(1);

    setMetadata([
      [FIRST, enabled(good.root)],
      [SECOND, enabled(good.root)],
    ]);
    const recovered = await findWithAgents(agents, new Map(), { failures }, FIRST, SECOND);
    expect([...recovered.roots]).toEqual([[realpathSync(good.root), [FIRST, SECOND]]]);
    expect(failures.size).toBe(0);
    expect(reports()).toHaveLength(1);

    setMetadata([
      [FIRST, new Error("malformed metadata")],
      [SECOND, enabled(good.root)],
    ]);
    const repeated = await findWithAgents(agents, new Map(), { failures }, FIRST, SECOND);
    expect([...repeated.roots]).toEqual([[realpathSync(good.root), [SECOND]]]);
    expect(reports()).toHaveLength(2);
    expect(registryState().calls).toEqual([]);
  });

  it("scrubs ambient roots and caller identity from every child environment", () => {
    vi.stubEnv("COORDINATION_KIT_ROOT", "/ambient/root");
    vi.stubEnv("PI_ROAM_SESSION_ID", "ambient-roam");
    vi.stubEnv("PI_SESSION_ID", "ambient-pi");

    const listed = relayChildEnv("/confirmed/one");
    const streamed = relayChildEnv("/confirmed/two", FIRST);

    expect(listed.COORDINATION_KIT_ROOT).toBe("/confirmed/one");
    expect(streamed.COORDINATION_KIT_ROOT).toBe("/confirmed/two");
    expect(listed.PI_ROAM_SESSION_ID).toBeUndefined();
    expect(listed.PI_SESSION_ID).toBeUndefined();
    expect(streamed.PI_ROAM_SESSION_ID).toBe(FIRST);
    expect(streamed.PI_SESSION_ID).toBeUndefined();
    expect(process.env.COORDINATION_KIT_ROOT).toBe("/ambient/root");
    expect(process.env.PI_ROAM_SESSION_ID).toBe("ambient-roam");
  });
});

const OPERATION_HOST_KEY = "coordination-kit.pi-extension.operationHost";
const OPERATION_V1_STUB = dataModule(`
export const admin = "admin";
export const viewer = "viewer";
export const ArchivedList = "ArchivedList";
export const SelectionList = "SelectionList";
export const ThingsList = "ThingsList";
export const Workspace = "Workspace";
export const WorkspaceId = { kind: "string" };
export function obj(fields) { return { kind: "object", fields }; }
export function str() { return { kind: "string" }; }
export function nul() { return { kind: "null" }; }
export function method(input, output) { return { input, output }; }
export function checkValue(schema, value) {
  if (schema?.kind === "string") {
    return typeof value === "string" ? undefined : "expected a string";
  }
  if (schema?.kind !== "object") return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "expected an object";
  for (const key of Object.keys(schema.fields)) if (!(key in value)) return "missing " + key;
  if (typeof value.workspaceRoot !== "string") return "workspaceRoot must be a string";
  if (value.model !== null) {
    if (typeof value.model !== "object" || value.model === null) return "invalid model";
    for (const key of ["provider", "model", "thinking"]) {
      if (typeof value.model[key] !== "string") return "invalid model " + key;
    }
  }
  return undefined;
}
export function idOf(kind, row) { return row.kind === kind.name ? row.thing : undefined; }
export function withTicks(reference, name) { return reference[name]; }
export function sessionOf(workspace) { return workspace; }
export function contribute() {}
export async function sleep() {}
export async function untilAborted() {}
export function plugin(name) {
  return {
    name,
    id: (part) => name + "." + part,
    selection: (part) => ({ name: part }),
    messages: (catalog) => ({ message: (key) => catalog.en[key] }),
    thing: (kind, config) => ({ name: kind, contract: kind + "-contract", ...config }),
    thingValue: (kind, name, config) => ({ kind, name, ...config }),
  };
}
export function withAbortSignal(signal, context) {
  const parent = context.abortSignal;
  return {
    ...context,
    abortSignal: parent === undefined ? signal : AbortSignal.any([parent, signal]),
  };
}
export function withCancel(context) {
  const controller = new AbortController();
  return {
    context: withAbortSignal(controller.signal, context),
    cancel: (reason) => controller.abort(reason),
  };
}
export function awaitWithContext(promise, context) {
  const signal = context.abortSignal;
  if (signal === undefined) return promise;
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then((value) => {
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    }, (error) => {
      signal.removeEventListener("abort", onAbort);
      reject(error);
    });
  });
}
export async function until(source, done, context) {
  const watch = await source.watch(context);
  let abandon = () => undefined;
  try {
    context.abortSignal?.throwIfAborted();
    if (done(watch.value)) return watch.value;
    return await new Promise((resolve, reject) => {
      abandon = () => reject(context.abortSignal?.reason ?? new Error("cancelled"));
      context.abortSignal?.addEventListener("abort", abandon, { once: true });
      watch.closed.then((end) => reject(end.error ?? new Error("watch " + end.kind)));
      try {
        watch.start(async (call) => {
          try {
            if (call.kind === "value" && done(call.value)) resolve(call.value);
          } catch (error) {
            reject(error);
          }
        });
      } catch (error) {
        reject(error);
      }
    });
  } finally {
    context.abortSignal?.removeEventListener("abort", abandon);
    await watch.stop();
  }
}
`);

const OPERATION_PEER_STUB = dataModule(`
export const Project = "Project";
export const ThisDevice = { name: "ThisDevice" };
export const SessionModels = "SessionModels";
export const OneThing = "OneThing";
export const People = "People";
export const ServerRuntime = "ServerRuntime";
export const Things = "Things";
export const AgentKind = { contract: "AgentKind.contract", name: "AgentKind" };
export const SessionDefaultsKind = { contract: "SessionDefaults.contract", name: "SessionDefaults" };
export const SessionControl = "SessionControl";
export const SessionWorkspace = { name: "SessionWorkspace" };
export const ModelChoice = { kind: "model" };
export const ModelChoiceOrNull = { kind: "model-or-null" };
export async function makeWorkspace(...args) {
  return Reflect.get(globalThis, Symbol.for("${OPERATION_HOST_KEY}")).makeWorkspace(...args);
}
export async function makeThing(...args) {
  return Reflect.get(globalThis, Symbol.for("${OPERATION_HOST_KEY}")).makeThing(...args);
}
export async function nearestDefaults(...args) {
  return Reflect.get(globalThis, Symbol.for("${OPERATION_HOST_KEY}")).nearestDefaults(...args);
}
`);
const OPERATION_ROOT_STUB = dataModule(`
export function workspaceRoot(folder) {
  return Reflect.get(globalThis, Symbol.for("${OPERATION_HOST_KEY}")).workspaceRoot(folder);
}
export function canonicalWorkspaceRoot(root) {
  return Reflect.get(globalThis, Symbol.for("${OPERATION_HOST_KEY}")).canonicalWorkspaceRoot(root);
}
export function canonicalFolder(folder) {
  return Reflect.get(globalThis, Symbol.for("${OPERATION_HOST_KEY}")).canonicalFolder(folder);
}
`);

interface OperationPrincipal {
  readonly kind: "person";
  readonly person: string;
  readonly name: string;
}
interface OperationRootOptions {
  readonly principal?: OperationPrincipal | undefined;
}
interface OperationContext {
  readonly abortSignal: AbortSignal | undefined;
  readonly principal: OperationPrincipal | undefined;
  readonly get: (token: unknown, params: Record<string, unknown>) => Promise<unknown>;
}
interface OwnerRead {
  readonly principal: OperationPrincipal;
  readonly token: unknown;
  readonly params: Record<string, unknown>;
}

interface OperationHost {
  root<T>(
    fn: (ctx: OperationContext) => Promise<T>,
    context: OperationContext,
    options?: OperationRootOptions,
  ): Promise<T>;
}

type RunSocketOperation = (
  request: Record<string, unknown>,
  host: OperationHost,
  context: OperationContext,
  signal?: AbortSignal,
) => Promise<object>;
type SelectionRow = Record<string, unknown> & { readonly parent: string; readonly row: string };
type LiveRows = (
  selection: { readonly name: string },
  ctx: OperationContext,
) => Promise<SelectionRow[]>;
interface OperationModule {
  readonly runSocketOperation: RunSocketOperation;
  readonly liveRows: LiveRows;
}

/** Load fresh real modules at unique paths with behavioural peers and injected canonical roots. */
function loadOperationModule(): OperationModule {
  const folder = new URL("../../../extensions/pi-roam/", import.meta.url);
  const directory = mkdtempSync(join(tmpdir(), "ck-pi-operation-"));
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@earendil-works/pi-roam/v1") {
        return { shortCircuit: true, url: OPERATION_V1_STUB };
      }
      if (specifier.startsWith("@earendil-works/pi-roam/")) {
        return { shortCircuit: true, url: OPERATION_PEER_STUB };
      }
      if (specifier === "./root.ts") {
        return { shortCircuit: true, url: OPERATION_ROOT_STUB };
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    for (const name of [
      "socket.ts",
      "contract.ts",
      "currentWatch.ts",
      "defaults.ts",
      "plugin.ts",
    ]) {
      copyFileSync(fileURLToPath(new URL(name, folder)), join(directory, name));
    }
    const load = createRequire(import.meta.url);
    return load(join(directory, "socket.ts")) as OperationModule;
  } finally {
    hooks.deregister();
    rmSync(directory, { recursive: true, force: true });
  }
}

type OpCall<T> =
  | { readonly kind: "value"; readonly value: T; readonly retired: boolean }
  | { readonly kind: "failed"; readonly error: unknown; readonly retired: boolean };
type OpEnd =
  { readonly kind: "stopped" | "ended" } | { readonly kind: "failed"; readonly error: unknown };
type OpListener<T> = (call: OpCall<T>) => Promise<void>;

class OpHandle<T> {
  readonly closed: Promise<OpEnd>;
  private readonly source: OpWatch<T>;
  private listener: OpListener<T> | undefined;
  private end: ((end: OpEnd) => void) | undefined;
  private stopped = false;

  constructor(source: OpWatch<T>, context: OperationContext) {
    this.source = source;
    this.closed = new Promise<OpEnd>((resolve) => {
      this.end = resolve;
    });
    context.abortSignal?.addEventListener("abort", () => void this.stop(), { once: true });
  }

  get value(): T {
    return this.source.value;
  }

  start(listener: OpListener<T>): void {
    if (this.stopped) throw new Error("watch already stopped");
    this.source.startCount += 1;
    const close =
      typeof this.source.closeOnStart === "number"
        ? this.source.closeOnStart === this.source.startCount
        : this.source.closeOnStart;
    if (close) {
      void this.stop();
      return;
    }
    this.listener = listener;
    if (this.source.holdFirst) {
      this.source.pendingStarts.add(this);
      return;
    }
    const first = this.source.firstCalls.shift() ??
      this.source.firstCall ?? {
        kind: "value" as const,
        value: this.source.value,
        retired: false,
      };
    queueMicrotask(() => {
      if (this.stopped) return;
      this.emit(first);
      this.source.afterFirst?.(this);
    });
  }

  emit(call: OpCall<T>): void {
    if (this.stopped || this.listener === undefined) return;
    try {
      void this.listener(call).catch((error: unknown) => {
        this.finish({ kind: "failed", error });
      });
    } catch (error) {
      this.finish({ kind: "failed", error });
    }
  }

  async stop(): Promise<void> {
    this.source.stopCalled += 1;
    if (this.source.stopGate !== undefined) await this.source.stopGate;
    this.finish({ kind: "stopped" });
  }

  finish(end: OpEnd): void {
    if (this.stopped) return;
    this.stopped = true;
    this.source.handles.delete(this);
    this.source.pendingStarts.delete(this);
    this.source.stops += 1;
    this.end?.(end);
  }
}

class OpWatch<T> {
  readonly handles = new Set<OpHandle<T>>();
  readonly pendingStarts = new Set<OpHandle<T>>();
  readonly firstCalls: OpCall<T>[] = [];
  private currentValue: T;
  firstCall: OpCall<T> | undefined;
  closeOnStart: boolean | number = false;
  startCount = 0;
  holdFirst = false;
  readonly openGates: Promise<void>[] = [];
  openGate: Promise<void> | undefined;
  stopGate: Promise<void> | undefined;
  beforeRead: (() => void) | undefined;
  acquisitions = 0;
  stops = 0;
  stopCalled = 0;
  afterFirst: ((handle: OpHandle<T>) => void) | undefined;

  constructor(value: T) {
    this.currentValue = value;
  }

  get value(): T {
    this.beforeRead?.();
    return this.currentValue;
  }

  set value(next: T) {
    this.currentValue = next;
  }

  get active(): number {
    return this.handles.size;
  }

  async watch(context: OperationContext): Promise<OpHandle<T>> {
    context.abortSignal?.throwIfAborted();
    this.acquisitions += 1;
    // Deliberately do not re-check abortion after a gate: shared helpers stop a late losing open.
    const gate = this.openGates.shift() ?? this.openGate;
    if (gate !== undefined) await gate;
    const handle = new OpHandle(this, context);
    this.handles.add(handle);
    return handle;
  }

  releaseFirst(call?: OpCall<T>): void {
    for (const handle of [...this.pendingStarts]) {
      this.pendingStarts.delete(handle);
      const first = call ??
        this.firstCalls.shift() ??
        this.firstCall ?? {
          kind: "value" as const,
          value: this.value,
          retired: false,
        };
      handle.emit(first);
      this.afterFirst?.(handle);
    }
  }

  publish(call: OpCall<T>): void {
    if (call.kind === "value") this.value = call.value;
    for (const handle of [...this.handles]) handle.emit(call);
  }
}

type OperationRefState =
  | { readonly kind: "live" | "loading" }
  | { readonly kind: "failed"; readonly cause: { readonly error: unknown } }
  | { readonly kind: "ended"; readonly error: unknown };
interface MetadataRows {
  readonly rows: Record<string, unknown>[];
  readonly moreAfter: boolean;
}
interface ProjectFixture {
  readonly name: string;
  readonly parent: string;
  readonly workspace: string;
  readonly folder: string | null;
  readonly kind: "folder" | "scratch";
  readonly machine: string;
  readonly model: Model | null;
  lookupError: Error | undefined;
}
interface ProjectLocationOptions {
  readonly kind?: "folder" | "scratch";
  readonly machine?: string;
}
interface AgentFixture {
  readonly model: OpWatch<Model | null>;
  readonly location: OpWatch<Location>;
  readonly main: OpWatch<string | null>;
  readonly state: OpWatch<OperationRefState>;
  beforeLocationRead: (() => void) | undefined;
  beforeSetModel: (() => void) | undefined;
  reference: Record<string, unknown>;
}
interface MetadataFixture {
  readonly list: OpWatch<MetadataRows>;
  readonly listState: OpWatch<OperationRefState>;
  readonly referenceState: OpWatch<OperationRefState>;
  readonly root: OpWatch<string>;
  readonly model: OpWatch<Model | null>;
  reference: Record<string, unknown>;
  reads: number;
}
interface LiveChildRow {
  readonly workspace: string;
  readonly kind: string;
  readonly name: string;
  readonly leaf: boolean;
  readonly presence: { readonly kind: "inert" };
}
interface ArchivedChildRow {
  readonly workspace: string;
  readonly kind: string;
  readonly name: string;
  readonly parent: string;
  readonly archivedAt: number;
}
interface LiveChildren {
  readonly rows: LiveChildRow[];
  readonly moreAfter: false;
}
interface ArchivedChildren {
  readonly rows: ArchivedChildRow[];
  readonly moreAfter: boolean;
}
interface SelectionRows {
  readonly rows: SelectionRow[];
  readonly moreAfter: boolean;
}
interface SelectionFixture {
  readonly screen: string;
  readonly selection: string;
  readonly state: OpWatch<OperationRefState>;
  readonly list: OpWatch<SelectionRows>;
  more: (ctx: OperationContext) => Promise<unknown>;
}
interface WorkspaceInfo {
  readonly present: boolean;
  readonly parent: string | null;
  readonly name: string | null;
}
interface DuplicateFixture {
  readonly workspaceState: OpWatch<OperationRefState>;
  readonly children: OpWatch<LiveChildren>;
  readonly info: OpWatch<unknown>;
  readonly archivedState: OpWatch<OperationRefState>;
  readonly archived: OpWatch<ArchivedChildren>;
  more: (ctx: OperationContext) => Promise<unknown>;
}
interface SessionFixture {
  archived: boolean;
  attention: "idle" | "working";
  readonly parent: string | null;
  name: string | null;
}
interface SessionOptions {
  readonly archived?: boolean;
  readonly attention?: "idle" | "working";
  readonly parent?: string | null;
  readonly name?: string | null;
}
type MetadataMode =
  | "valid"
  | "malformed"
  | "empty"
  | "stale"
  | "failed"
  | "loading"
  | "paged"
  | "reference-loading"
  | "reference-failed"
  | "call-failed"
  | "retained-empty"
  | "first-empty";

const ROOT_A = "/root-a";
const ROOT_B = "/root-b";
const FOLDER_A = `${ROOT_A}/project/folder`;
const FOLDER_B = `${ROOT_B}/project/folder`;
const ALIAS_OUTSIDE = `${ROOT_A}/alias-outside`;
const CANONICAL_OUTSIDE = `${ROOT_B}/canonical-outside`;
const ALIAS_CREATE = `${ROOT_A}/alias-create`;
const CANONICAL_CREATE = `${ROOT_A}/canonical/create`;
const ALIAS_PROJECT = `${ROOT_A}/alias-project`;
const CANONICAL_PROJECT = `${ROOT_A}/canonical/project`;
const ALIAS_MOVE = `${ROOT_A}/alias-move`;
const CANONICAL_MOVE = `${ROOT_A}/canonical/move`;
const PI = "pi-root";
const OWNER_PERSON = "owner-person";
const OWNER_NAME = "Synthetic Owner";
const LIVE_STATE: OperationRefState = { kind: "live" };

function referenceFailure(kind: "failed" | "ended", cause: Error): OperationRefState {
  return kind === "failed" ? { kind, cause: { error: cause } } : { kind, error: cause };
}

function metadataRow(session: string): Record<string, unknown> {
  return {
    kind: "root",
    name: "Coordination Kit root",
    thing: `root-${session}`,
    hidden: false,
    available: true,
    letIn: true,
    blocked: null,
  };
}

function selectionRow(name: string): SelectionRow {
  return { name, parent: PI, row: `row-${name}` };
}

function operationGate(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function liveChild(name: string): LiveChildRow {
  return {
    workspace: FIRST,
    kind: "SessionWorkspace",
    name,
    leaf: true,
    presence: { kind: "inert" },
  };
}

function archivedChild(project: string, name: string): ArchivedChildRow {
  return {
    workspace: FIRST,
    kind: "SessionWorkspace",
    name,
    parent: project,
    archivedAt: 1,
  };
}

class OperationHarness {
  readonly projects: ProjectFixture[] = [];
  readonly agents = new Map<string, AgentFixture>();
  readonly metadata = new Map<string, MetadataFixture>();
  readonly duplicates = new Map<string, DuplicateFixture>();
  readonly selections: SelectionFixture[] = [];
  readonly sessions = new Map<string, SessionFixture>();
  readonly archiveInputs: { workspace: string; archived: boolean; parent: string }[] = [];
  readonly archiveActiveWatches: number[] = [];
  readonly workspaceReads: string[] = [];
  readonly renameInputs: { workspace: string; name: string }[] = [];
  readonly ownerContexts: OperationContext[] = [];
  readonly ownerReads: OwnerRead[] = [];
  readonly rootLookups: string[] = [];
  readonly canonicalFolderLookups: string[] = [];
  readonly calls: string[] = [];
  readonly creationInputs: unknown[] = [];
  readonly moveInputs: unknown[] = [];
  readonly operations: Promise<unknown>[] = [];
  readonly rootPromises: Promise<unknown>[] = [];
  readonly watchers: { readonly active: number }[] = [];
  agentReads = 0;
  selectionHandler: ((fixture: SelectionFixture, index: number) => void) | undefined;
  afterGet: ((token: unknown, params: Record<string, unknown>) => void) | undefined;
  beforeMarkEnabled: (() => void) | undefined;
  readonly context: OperationContext;
  readonly host: OperationHost;
  makeThingError: Error | undefined;
  makeThingGate: Promise<void> | undefined;
  offeredModel: Model = MODEL;
  cleanupError: Error | undefined;
  closeOnRead: number | undefined;
  rootFor: (folder: string) => string | null | Error = (folder) => {
    if (folder.startsWith(ROOT_A)) return ROOT_A;
    if (folder.startsWith(ROOT_B)) return ROOT_B;
    if (folder.startsWith("/failure")) return new Error("root lookup failed");
    return null;
  };
  canonicalFor: (root: string) => string | Error = (root) =>
    root.startsWith("/noncanonical") ? new Error("root is not canonical") : root;
  canonicalFolderFor: (folder: string) => string | Error = (folder) => folder;
  private createdProjects = 0;
  private readonly cleanupController = new AbortController();
  private readonly runOperation: RunSocketOperation;

  constructor(runOperation: RunSocketOperation) {
    this.runOperation = runOperation;
    this.context = {
      abortSignal: this.cleanupController.signal,
      principal: undefined,
      get: (token, params) => this.getWithHooks(token, params),
    };
    this.host = {
      root: <T>(
        fn: (ctx: OperationContext) => Promise<T>,
        scoped: OperationContext,
        options?: OperationRootOptions,
      ): Promise<T> => {
        let context: OperationContext;
        if (options?.principal === undefined) {
          context = { ...this.context, ...scoped };
        } else {
          const principal = options.principal;
          context = {
            abortSignal: scoped.abortSignal,
            principal,
            get: (token, params) => {
              this.ownerReads.push({ principal, token, params });
              return this.getWithHooks(token, params);
            },
          };
          this.ownerContexts.push(context);
        }
        const promise = fn(context);
        this.rootPromises.push(promise);
        void promise.catch(() => undefined);
        return promise;
      },
    };
  }

  private track<T>(watch: OpWatch<T>): OpWatch<T> {
    this.watchers.push(watch);
    return watch;
  }

  activeWatches(): number {
    return this.watchers.reduce((total, watch) => total + watch.active, 0);
  }

  get creationCount(): number {
    return this.creationInputs.length;
  }

  async expectClosed(): Promise<void> {
    await vi.waitFor(() => expect(this.activeWatches()).toBe(0), WAIT);
  }

  activate(): void {
    Reflect.set(globalThis, Symbol.for(OPERATION_HOST_KEY), this);
  }

  run(request: Record<string, unknown>, signal?: AbortSignal): Promise<object> {
    this.activate();
    const operation = this.runOperation(request, this.host, this.context, signal);
    this.operations.push(operation);
    void operation.catch(() => undefined);
    return operation;
  }

  async close(): Promise<void> {
    this.cleanupController.abort(new Error("harness closed"));
    await Promise.allSettled(this.operations);
    await this.expectClosed();
  }

  addProject(
    name: string,
    workspace: string,
    folder: string | null,
    model: Model | null = MODEL,
    options: ProjectLocationOptions = {},
  ): void {
    this.projects.push({
      name,
      parent: PI,
      workspace,
      folder,
      kind: options.kind ?? "folder",
      machine: options.machine ?? MACHINE,
      model,
      lookupError: undefined,
    });
  }

  addSession(session: string, options: SessionOptions = {}): void {
    this.sessions.set(session, {
      archived: options.archived ?? false,
      attention: options.attention ?? "idle",
      parent: options.parent === undefined ? "project-a" : options.parent,
      name: options.name === undefined ? "synthetic-session" : options.name,
    });
    const fixture = this.duplicates.get(session);
    if (fixture) fixture.info.value = this.workspaceInfo(session);
  }

  duplicateProject(project: string): DuplicateFixture {
    const existing = this.duplicates.get(project);
    if (existing) return existing;
    const fixture: DuplicateFixture = {
      workspaceState: this.track(new OpWatch<OperationRefState>(LIVE_STATE)),
      children: this.track(new OpWatch<LiveChildren>({ rows: [], moreAfter: false })),
      info: this.track(new OpWatch<unknown>(this.workspaceInfo(project))),
      archivedState: this.track(new OpWatch<OperationRefState>(LIVE_STATE)),
      archived: this.track(new OpWatch<ArchivedChildren>({ rows: [], moreAfter: false })),
      more: async () => {
        throw new Error("archived project children did not advance");
      },
    };
    this.duplicates.set(project, fixture);
    return fixture;
  }

  addAgent(
    session: string,
    model: Model | null,
    location: Location = { machine: MACHINE, folder: `${ROOT_A}/old` },
  ): void {
    const modelWatch = this.track(new OpWatch<Model | null>(model));
    const locationWatch = this.track(new OpWatch<Location>(location));
    const mainWatch = this.track(new OpWatch<string | null>("1"));
    const state = this.track(new OpWatch<OperationRefState>(LIVE_STATE));
    const agent: AgentFixture = {
      model: modelWatch,
      location: locationWatch,
      main: mainWatch,
      state,
      beforeLocationRead: undefined,
      beforeSetModel: undefined,
      reference: {},
    };
    locationWatch.beforeRead = () => agent.beforeLocationRead?.();
    agent.reference = {
      model: modelWatch,
      location: locationWatch,
      main: mainWatch,
      state,
      configure: {
        setModel: async ({ model: next }: { model: Model }) => {
          agent.beforeSetModel?.();
          this.calls.push("setModel");
          modelWatch.publish({ kind: "value", value: next, retired: false });
        },
        moveLocation: async (args: { location: { folder: string; machine: string } }) => {
          this.calls.push("moveLocation");
          this.moveInputs.push(args);
          agent.location.value = args.location;
        },
      },
    };
    this.agents.set(session, agent);
  }

  addMetadata(
    session: string,
    root: string,
    model: Model | null,
    mode: MetadataMode = "valid",
  ): MetadataFixture {
    const row = metadataRow(session);
    const validRows = (): MetadataRows => ({ rows: [row], moreAfter: false });
    const list = this.track(new OpWatch<MetadataRows>(validRows()));
    const listState = this.track(new OpWatch<OperationRefState>(LIVE_STATE));
    const referenceState = this.track(new OpWatch<OperationRefState>(LIVE_STATE));
    const rootWatch = this.track(new OpWatch(root));
    const modelWatch = this.track(new OpWatch<Model | null>(model));
    if (mode === "malformed") rootWatch.value = "";
    if (mode === "empty") list.value = { rows: [], moreAfter: false };
    if (mode === "stale") listState.value = { kind: "ended", error: new Error("stale") };
    if (mode === "failed") {
      listState.value = { kind: "failed", cause: { error: new Error("failed") } };
    }
    if (mode === "loading") listState.value = { kind: "loading" };
    if (mode === "paged") list.value = { rows: [row], moreAfter: true };
    if (mode === "reference-loading") referenceState.value = { kind: "loading" };
    if (mode === "reference-failed") {
      referenceState.value = { kind: "failed", cause: { error: new Error("reference failed") } };
    }
    if (mode === "call-failed") {
      list.firstCall = { kind: "failed", error: new Error("listener failed"), retired: false };
    }
    if (mode === "retained-empty") {
      list.value = { rows: [], moreAfter: false };
      list.firstCall = { kind: "value", value: validRows(), retired: false };
    }
    if (mode === "first-empty") {
      list.firstCall = { kind: "value", value: { rows: [], moreAfter: false }, retired: false };
    }
    const fixture = {
      list,
      listState,
      referenceState,
      root: rootWatch,
      model: modelWatch,
      reference: {},
      reads: 0,
    } as MetadataFixture;
    fixture.reference = {
      state: referenceState,
      read: { workspaceRoot: rootWatch, model: modelWatch },
      manage: {
        markEnabled: async ({ model: expected }: { model: Model }) => {
          this.beforeMarkEnabled?.();
          this.calls.push("markEnabled");
          expect(expected).toEqual(model);
          modelWatch.publish({ kind: "value", value: null, retired: false });
        },
      },
    };
    list.afterFirst = (handle) => {
      fixture.reads += 1;
      if (fixture.reads === this.closeOnRead) void handle.stop();
    };
    this.metadata.set(session, fixture);
    return fixture;
  }

  async makeWorkspace(
    _things: unknown,
    kind: unknown,
    args: { workspace: string; name: string; input: unknown },
    _ctx: unknown,
  ): Promise<{ workspace: string }> {
    void _ctx;
    const project = kind === "Project";
    const session =
      typeof kind === "object" &&
      kind !== null &&
      "name" in kind &&
      kind.name === "SessionWorkspace";
    if (!project && !session) {
      throw new Error(`unsupported workspace kind ${String(kind)}`);
    }
    this.calls.push(project ? "makeProject" : "makeSession");
    this.creationInputs.push(args.input);
    return { workspace: project ? `project-new-${++this.createdProjects}` : FIRST };
  }

  async makeThing(
    _things: unknown,
    kind: unknown,
    args: {
      workspace: string;
      input: { workspaceRoot: string; model: Model | null };
    },
    _ctx: unknown,
  ): Promise<{ thing: string }> {
    void _ctx;
    if (typeof kind !== "object" || kind === null || !("name" in kind) || kind.name !== "root") {
      throw new Error(`unsupported thing kind ${String(kind)}`);
    }
    this.calls.push("makeThing");
    // This gate deliberately ignores cancellation. A test proves that late active work can commit.
    await this.makeThingGate;
    if (this.makeThingError) throw this.makeThingError;
    this.addMetadata(args.workspace, args.input.workspaceRoot, args.input.model);
    return { thing: `${args.workspace}-root` };
  }

  async nearestDefaults(workspace: string): Promise<Record<string, unknown>> {
    const project = this.projects.find((row) => row.workspace === workspace);
    if (project?.lookupError) throw project.lookupError;
    return {
      location:
        project?.folder == null
          ? null
          : project.kind === "scratch"
            ? { kind: "scratch", machine: project.machine }
            : {
                kind: "folder",
                location: { folder: project.folder, machine: project.machine },
              },
      model: project?.model ?? MODEL,
    };
  }

  workspaceRoot(folder: string): string | null {
    this.rootLookups.push(folder);
    const root = this.rootFor(folder);
    if (root instanceof Error) throw root;
    return root;
  }

  canonicalWorkspaceRoot(root: string): string {
    const canonical = this.canonicalFor(root);
    if (canonical instanceof Error) throw canonical;
    return canonical;
  }

  canonicalFolder(folder: string): string {
    this.canonicalFolderLookups.push(folder);
    const canonical = this.canonicalFolderFor(folder);
    if (canonical instanceof Error) throw canonical;
    return canonical;
  }

  private metadataFor(session: string): MetadataFixture {
    return this.metadata.get(session) ?? this.addMetadata(session, ROOT_A, null, "empty");
  }

  private workspaceInfo(workspace: string): WorkspaceInfo {
    const session = this.sessions.get(workspace);
    if (!session) return { present: false, parent: null, name: null };
    return {
      present: !session.archived,
      parent: session.archived ? null : session.parent,
      name: session.archived ? null : session.name,
    };
  }

  private async getWithHooks(token: unknown, params: Record<string, unknown>): Promise<unknown> {
    const value = await this.get(token, params);
    this.afterGet?.(token, params);
    return value;
  }

  private async get(token: unknown, params: Record<string, unknown>): Promise<unknown> {
    if (token === "People") {
      return {
        owner: async () => ({ person: OWNER_PERSON, name: OWNER_NAME }),
      };
    }
    if (token === "Things") {
      return {
        pi: async () => PI,
        archivedOf: async ({ workspaces }: { workspaces: string[] }) =>
          workspaces.flatMap((workspace) => {
            const session = this.sessions.get(workspace);
            return session ? [{ workspace, archived: session.archived }] : [];
          }),
        factsOf: async ({ rows }: { rows: string[] }) =>
          rows.flatMap((row) => {
            const session = this.sessions.get(row);
            return session ? [{ row, attention: session.attention }] : [];
          }),
      };
    }
    if (token === "SelectionList") {
      const screen = String(params.screen);
      const selection = String(params.selection);
      if (params.workspace !== PI) {
        throw new Error(`unexpected selection workspace ${String(params.workspace)}`);
      }
      const rows: SelectionRow[] =
        selection === "projects"
          ? this.projects.map((project) => ({
              name: project.name,
              parent: project.parent,
              row: project.workspace,
            }))
          : [...this.agents.keys()].map((session) => ({
              parent: session,
              row: `agent-${session}`,
            }));
      const fixture: SelectionFixture = {
        screen,
        selection,
        state: this.track(new OpWatch<OperationRefState>(LIVE_STATE)),
        list: this.track(new OpWatch<SelectionRows>({ rows, moreAfter: false })),
        more: async () => {
          throw new Error("unexpected selection pagination");
        },
      };
      this.selections.push(fixture);
      this.selectionHandler?.(fixture, this.selections.length - 1);
      return {
        state: fixture.state,
        list: fixture.list,
        more: async (ctx: OperationContext) => {
          this.calls.push(`selection:${screen}:more`);
          return fixture.more(ctx);
        },
      };
    }
    if (token === "ThingsList") {
      const workspace = params.workspace;
      if (params.from !== "here" || params.kind !== "root" || typeof workspace !== "string") {
        throw new Error("invalid Coordination Kit root list request");
      }
      const fixture = this.metadataFor(workspace);
      return { state: fixture.listState, list: fixture.list };
    }
    if (token === "root-contract") {
      const workspace = params.workspace;
      if (typeof workspace !== "string" || params.thing !== `root-${workspace}`) {
        throw new Error("invalid Coordination Kit root reference request");
      }
      return this.metadataFor(workspace).reference;
    }
    if (token === "AgentKind.contract") {
      const workspace = params.workspace;
      if (typeof workspace !== "string" || params.thing !== `agent-${workspace}`) {
        throw new Error("invalid AgentKind reference request");
      }
      this.agentReads += 1;
      const agent = this.agents.get(workspace);
      if (!agent) throw new Error("agent is absent");
      return agent.reference;
    }
    if (token === "OneThing") {
      if (params.kind !== "ThisDevice") {
        throw new Error(`unexpected machine kind ${String(params.kind)}`);
      }
      return { thing: { value: MACHINE } };
    }
    if (token === "SessionControl") {
      const sessionId = params.session;
      if (typeof sessionId !== "string") throw new Error("session must be a string");
      const session = this.sessions.get(sessionId);
      if (!session) throw new Error(`session ${sessionId} is absent`);
      return {
        stop: async () => {
          this.calls.push(`stop:${sessionId}`);
          session.attention = "idle";
        },
      };
    }
    if (token === "SessionModels") {
      if (params.agents !== "new" || typeof params.workspace !== "string") {
        throw new Error("invalid SessionModels request");
      }
      const offered = this.offeredModel;
      return {
        worker: {
          complete: this.track(new OpWatch(true)),
          list: async () => [
            {
              name: offered.provider,
              provider: offered.provider,
              providerName: offered.provider,
              models: [{ model: offered.model }],
            },
          ],
        },
      };
    }
    if (token === "ArchivedList") {
      if (typeof params.workspace !== "string") throw new Error("workspace must be a string");
      if (typeof params.screen !== "string" || params.screen === "") {
        throw new Error("screen must be a non-empty string");
      }
      const project = params.workspace;
      const fixture = this.duplicateProject(project);
      return {
        state: fixture.archivedState,
        list: fixture.archived,
        more: async (ctx: OperationContext) => {
          this.calls.push(`archived:${project}:more`);
          return fixture.more(ctx);
        },
      };
    }
    if (token === "Workspace") {
      if (typeof params.workspace !== "string") throw new Error("workspace must be a string");
      const project = params.workspace;
      this.workspaceReads.push(project);
      const fixture = this.duplicateProject(project);
      return {
        state: fixture.workspaceState,
        children: fixture.children,
        info: fixture.info,
        rename: {
          setName: async ({ name }: { name: string }) => {
            this.calls.push("rename");
            this.renameInputs.push({ workspace: project, name });
            const session = this.sessions.get(project);
            if (session) {
              session.name = name;
              const fixture = this.duplicates.get(project);
              if (fixture) fixture.info.value = this.workspaceInfo(project);
            }
          },
        },
        move: {
          archiveWorkspace: async ({
            workspace,
            archived,
          }: {
            workspace: string;
            archived: boolean;
          }) => {
            this.archiveActiveWatches.push(this.activeWatches());
            this.calls.push(`archive:${workspace}:${String(archived)}`);
            if (this.cleanupError) throw this.cleanupError;
            this.archiveInputs.push({ workspace, archived, parent: project });
            const session = this.sessions.get(workspace);
            if (session) {
              session.archived = archived;
              const fixture = this.duplicates.get(workspace);
              if (fixture) fixture.info.value = this.workspaceInfo(workspace);
            }
          },
        },
      };
    }
    throw new Error(`missing operation stub ${String(token)}`);
  }
}

function createRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    op: "create",
    project: "synthetic-project",
    folder: FOLDER_A,
    projectFolder: FOLDER_A,
    name: "synthetic-session",
    workspaceRoot: ROOT_A,
    ...overrides,
  };
}

function enableRequest(): Record<string, unknown> {
  return { op: "enable", session: FIRST };
}

describe("Pi Roam socket operation matrix", () => {
  let runOperation: RunSocketOperation;
  let liveRows: LiveRows;
  const harnesses: OperationHarness[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);

  beforeEach(() => {
    // Relay cases can repopulate contract and root caches, so isolate every operation case.
    const operationModule = loadOperationModule();
    runOperation = operationModule.runSocketOperation;
    liveRows = operationModule.liveRows;
    process.on("unhandledRejection", onUnhandled);
  });
  afterEach(async () => {
    process.off("unhandledRejection", onUnhandled);
    vi.useRealTimers();
    for (const harness of harnesses.splice(0)) await harness.close();
    expect(unhandled).toEqual([]);
  });

  function harness(): OperationHarness {
    const made = new OperationHarness(runOperation);
    harnesses.push(made);
    return made;
  }

  function enableHarness(
    current: Model | null,
    expected: Model | null,
    mode: MetadataMode | "missing" = "valid",
  ): OperationHarness {
    const made = harness();
    made.addAgent(FIRST, current);
    if (mode !== "missing") made.addMetadata(FIRST, ROOT_A, expected, mode);
    return made;
  }

  const REMOVAL_GUIDANCE =
    /Permanently remove[\s\S]*coordination-kit session remove[\s\S]*recreate[\s\S]*coordination-kit session start/;

  function sessionHarness(
    mode: MetadataMode | "missing" | "pending" | "enabled",
    options: SessionOptions & { readonly model?: Model | null } = {},
  ): OperationHarness {
    const made = harness();
    const { model, ...sessionOptions } = options;
    made.addProject("synthetic-project", "project-a", FOLDER_A);
    made.addSession(FIRST, sessionOptions);
    made.addAgent(FIRST, model === undefined ? MODEL : model);
    if (mode === "pending") made.addMetadata(FIRST, ROOT_A, MODEL, "valid");
    if (mode === "enabled") made.addMetadata(FIRST, ROOT_A, null, "valid");
    if (mode !== "missing" && mode !== "pending" && mode !== "enabled") {
      made.addMetadata(FIRST, ROOT_A, null, mode);
    }
    return made;
  }

  function setAgentFailure(made: OperationHarness, kind: "failed" | "ended", cause: Error): void {
    made.agents.get(FIRST)!.state.value = referenceFailure(kind, cause);
  }

  async function refusal(promise: Promise<unknown>): Promise<Error> {
    const error = await promise.then(
      () => {
        throw new Error("expected operation to refuse");
      },
      (error: unknown) => error,
    );
    expect(error).toBeInstanceOf(Error);
    return error as Error;
  }

  function expectActualCause(error: Error, cause: Error): void {
    expect(error.message).toContain(cause.message);
    expect(error === cause || error.cause === cause).toBe(true);
  }

  function expectImmediateCause(error: Error, cause: Error): void {
    expect(error === cause || error.cause === cause).toBe(true);
  }

  function expectNoMutation(made: OperationHarness): void {
    expect(made.creationCount).toBe(0);
    expect(made.renameInputs).toEqual([]);
    expect(made.moveInputs).toEqual([]);
    expect(made.archiveInputs).toEqual([]);
    expect(made.calls).not.toContain("setModel");
    expect(made.calls).not.toContain("markEnabled");
  }

  async function expectLaunchRefusal(made: OperationHarness, cause: Error): Promise<void> {
    const agent = made.agents.get(FIRST)!;
    const relayAgent = {
      ...agent.reference,
      main: watched(agent.main.value),
      model: agent.model,
      state: agent.state,
      settings: watched({
        rows: [{ conversation: "1", model: agent.model.value }],
        moreAfter: false,
      }),
      conversations: watched({
        rows: [{ conversation: "1", model: agent.model.value }],
        moreAfter: false,
      }),
    };
    const host = {
      root: (callback: (server: unknown) => Promise<unknown>) =>
        callback({
          get: async (token: unknown, params: Record<string, unknown>) =>
            token === "AgentKind.contract" ? relayAgent : made.context.get(token, params),
        }),
    };
    setMetadata([[FIRST, { workspaceRoot: ROOT_A, model: null }]]);
    Reflect.set(globalThis, RELAY_ROWS, [{ parent: FIRST, row: `agent-${FIRST}` }]);
    Reflect.set(globalThis, RELAY_REPORTS, []);

    const { roots } = await loadFindSessions()(new Set(), host, made.context);
    expect(roots.size).toBe(0);
    expect(
      reports().some((args) => {
        const error = args[1];
        return error === cause || (error instanceof Error && error.message.includes(cause.message));
      }),
    ).toBe(true);
  }

  async function expectQ11RestoreFailure(made: OperationHarness, cause: Error): Promise<void> {
    const error = await refusal(made.run({ op: "restore", session: FIRST }));
    expectActualCause(error, cause);
    expect(error.message).toMatch(REMOVAL_GUIDANCE);
    const restored = [{ workspace: FIRST, archived: false, parent: "project-a" }];
    expect(made.archiveInputs).toEqual(restored);
    expect(made.sessions.get(FIRST)?.archived).toBe(false);

    const listed = await refusal(made.run({ op: "list", sessions: [FIRST] }));
    expectActualCause(listed, cause);
    expect(listed.message).toMatch(REMOVAL_GUIDANCE);
    await expectLaunchRefusal(made, cause);

    // Verification and later refusal do not automatically re-archive the restored session.
    expect(made.archiveInputs).toEqual(restored);
    await made.expectClosed();
  }

  function readSelection(made: OperationHarness): Promise<SelectionRow[]> {
    made.activate();
    const reading = liveRows({ name: "projects" }, made.context);
    void reading.catch(() => undefined);
    return reading;
  }

  it("uses the first current selection call rather than retained rows", async () => {
    const made = harness();
    const current = selectionRow("current");
    made.selectionHandler = (fixture) => {
      fixture.list.value = { rows: [selectionRow("retained")], moreAfter: false };
      fixture.list.firstCall = {
        kind: "value",
        value: { rows: [current], moreAfter: false },
        retired: false,
      };
    };

    await expect(readSelection(made)).resolves.toEqual([current]);
    await made.expectClosed();
  });

  it.each(["failed", "retired", "closed"] as const)(
    "refuses a %s selection call despite retained complete rows",
    async (mode) => {
      const made = harness();
      made.selectionHandler = (fixture) => {
        fixture.list.value = { rows: [selectionRow("retained")], moreAfter: false };
        if (mode === "failed") {
          fixture.list.firstCall = {
            kind: "failed",
            error: new Error("selection failed"),
            retired: false,
          };
        }
        if (mode === "retired") {
          fixture.list.firstCall = {
            kind: "value",
            value: { rows: [], moreAfter: false },
            retired: true,
          };
        }
        if (mode === "closed") fixture.list.closeOnStart = true;
      };

      await expect(readSelection(made)).rejects.toThrow(/selection projects|watch ended/);
      await made.expectClosed();
    },
  );

  it.each(["idle", "repeated"] as const)(
    "refuses non-advancing selection more with %s page identity",
    async (mode) => {
      const made = harness();
      made.selectionHandler = (fixture) => {
        fixture.list.value = { rows: [selectionRow("first")], moreAfter: true };
        const page = fixture.list.value;
        fixture.more = async () => {
          if (mode === "repeated") {
            fixture.list.publish({ kind: "value", value: page, retired: false });
          }
        };
      };

      await expect(readSelection(made)).rejects.toThrow(
        "selection projects did not advance; lookup is incomplete",
      );
      await made.expectClosed();
    },
  );

  it("keeps fresh screens and paging windows independent for concurrent readers", async () => {
    const made = harness();
    const gates: ReturnType<typeof operationGate>[] = [];
    made.selectionHandler = (fixture, index) => {
      const label = index === 0 ? "one" : "two";
      fixture.list.value = { rows: [selectionRow(`${label}-1`)], moreAfter: true };
      const gate = operationGate();
      gates.push(gate);
      fixture.more = async () => {
        await gate.promise;
        fixture.list.publish({
          kind: "value",
          value: {
            rows: [selectionRow(`${label}-1`), selectionRow(`${label}-2`)],
            moreAfter: false,
          },
          retired: false,
        });
      };
    };

    const first = readSelection(made);
    await vi.waitFor(() => expect(gates).toHaveLength(1), WAIT);
    const second = readSelection(made);
    await vi.waitFor(() => expect(gates).toHaveLength(2), WAIT);
    expect(new Set(made.selections.map((fixture) => fixture.screen)).size).toBe(2);
    for (const fixture of made.selections) {
      expect(fixture.screen).toMatch(/socket-[0-9a-f]{12}$/u);
    }

    gates[0]!.release();
    await expect(first).resolves.toEqual([selectionRow("one-1"), selectionRow("one-2")]);
    expect(made.selections[1]!.list.active).toBe(1);
    gates[1]!.release();
    await expect(second).resolves.toEqual([selectionRow("two-1"), selectionRow("two-2")]);
    await made.expectClosed();
  });

  it("awaits paginated selection list and reference stops before resolving", async () => {
    const made = harness();
    const gate = operationGate();
    made.selectionHandler = (fixture) => {
      fixture.list.value = { rows: [selectionRow("first")], moreAfter: true };
      fixture.list.stopGate = gate.promise;
      fixture.more = async () => {
        fixture.list.publish({
          kind: "value",
          value: {
            rows: [selectionRow("first"), selectionRow("second")],
            moreAfter: false,
          },
          retired: false,
        });
      };
    };
    let settled = false;
    const reading = readSelection(made);
    void reading.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.waitFor(() => expect(made.selections).toHaveLength(1), WAIT);
    const fixture = made.selections[0]!;
    await vi.waitFor(() => expect(fixture.list.stopCalled).toBeGreaterThan(0), WAIT);
    expect(settled).toBe(false);
    gate.release();
    await expect(reading).resolves.toEqual([selectionRow("first"), selectionRow("second")]);
    expect(fixture!.list.stops).toBeGreaterThan(0);
    expect(fixture!.state.stops).toBeGreaterThan(0);
    await made.expectClosed();
  });

  it.each(["failed", "ended"] as const)(
    "refuses enable on %s AgentKind after acquisition with the actual cause",
    async (kind) => {
      const cause = new Error(`enable ${kind}`);
      const made = enableHarness(MODEL, MODEL);
      setAgentFailure(made, kind, cause);

      expectActualCause(await refusal(made.run(enableRequest())), cause);
      expectNoMutation(made);
      await made.expectClosed();
    },
  );

  it.each(["failed", "ended"] as const)(
    "refuses enable on %s AgentKind at setModel without mutation",
    async (kind) => {
      const cause = new Error(`setModel ${kind}`);
      const made = enableHarness(null, MODEL);
      const agent = made.agents.get(FIRST)!;
      agent.beforeSetModel = () => {
        setAgentFailure(made, kind, cause);
        throw cause;
      };

      expectActualCause(await refusal(made.run(enableRequest())), cause);
      expectNoMutation(made);
      await made.expectClosed();
    },
  );

  it.each(["failed", "ended"] as const)(
    "refuses enable on %s AgentKind at markEnabled without mutation",
    async (kind) => {
      const cause = new Error(`markEnabled ${kind}`);
      const made = enableHarness(MODEL, MODEL);
      made.beforeMarkEnabled = () => {
        setAgentFailure(made, kind, cause);
        throw cause;
      };

      expectActualCause(await refusal(made.run(enableRequest())), cause);
      expectNoMutation(made);
      await made.expectClosed();
    },
  );

  it.each(["failed", "ended"] as const)(
    "refuses list on %s AgentKind after acquisition with the actual cause",
    async (kind) => {
      const cause = new Error(`list ${kind}`);
      const made = sessionHarness("enabled", { model: MODEL });
      setAgentFailure(made, kind, cause);

      expectActualCause(await refusal(made.run({ op: "list", sessions: [FIRST] })), cause);
      expectNoMutation(made);
      await made.expectClosed();
    },
  );

  it.each(["failed", "ended"] as const)(
    "refuses list on %s AgentKind between host awaits",
    async (kind) => {
      const cause = new Error(`list between ${kind}`);
      const made = sessionHarness("enabled", { model: MODEL });
      made.afterGet = (token, params) => {
        if (token === "Workspace" && params.workspace === FIRST) {
          setAgentFailure(made, kind, cause);
        }
      };

      expectActualCause(await refusal(made.run({ op: "list", sessions: [FIRST] })), cause);
      expectNoMutation(made);
      await made.expectClosed();
    },
  );

  it.each(["failed", "ended"] as const)(
    "refuses rename on %s AgentKind after acquisition without mutation",
    async (kind) => {
      const cause = new Error(`rename ${kind}`);
      const made = sessionHarness("enabled", { model: MODEL });
      setAgentFailure(made, kind, cause);

      expectActualCause(
        await refusal(made.run({ op: "name", session: FIRST, name: "renamed" })),
        cause,
      );
      expectNoMutation(made);
      await made.expectClosed();
    },
  );

  it.each(["failed", "ended"] as const)(
    "refuses rename on %s AgentKind between host awaits without mutation",
    async (kind) => {
      const cause = new Error(`rename between ${kind}`);
      const made = sessionHarness("enabled", { model: MODEL });
      made.afterGet = (token, params) => {
        if (token === "Workspace" && params.workspace === FIRST) {
          setAgentFailure(made, kind, cause);
        }
      };

      expectActualCause(
        await refusal(made.run({ op: "name", session: FIRST, name: "renamed" })),
        cause,
      );
      expectNoMutation(made);
      await made.expectClosed();
    },
  );

  it.each([
    { kind: "failed", identical: true, branch: "identical" },
    { kind: "failed", identical: false, branch: "changed" },
    { kind: "ended", identical: true, branch: "identical" },
    { kind: "ended", identical: false, branch: "changed" },
  ] as const)(
    "refuses $kind AgentKind in the $branch move branch with retained values and no mutation",
    async ({ kind, identical }) => {
      const cause = new Error(`move ${kind} ${String(identical)}`);
      const made = enableHarness(MODEL, null);
      const agent = made.agents.get(FIRST)!;
      const current = agent.location.value;
      if (!current) throw new Error("missing current location");
      const folder = identical ? current.folder : `${ROOT_A}/new-folder`;
      agent.beforeLocationRead = () => setAgentFailure(made, kind, cause);

      expectActualCause(await refusal(made.run({ op: "move", session: FIRST, folder })), cause);
      expectNoMutation(made);
      expect(agent.model.value).toEqual(MODEL);
      expect(agent.location.value).not.toBeNull();
      expect(agent.main.value).toBe("1");
      await made.expectClosed();
    },
  );

  describe("current AgentKind member operation watches", () => {
    const memberCases = [
      ["model", "enable"],
      ["location", "move"],
      ["main", "move"],
    ] as const;
    type MemberCase = (typeof memberCases)[number];
    type Member = MemberCase[0];

    function watchFor(made: OperationHarness, member: Member) {
      const agent = made.agents.get(FIRST);
      expect(agent).toBeDefined();
      return member === "model"
        ? agent!.model
        : member === "location"
          ? agent!.location
          : agent!.main;
    }

    function requestFor(operation: MemberCase[1]): Record<string, unknown> {
      return operation === "enable"
        ? enableRequest()
        : { op: "move", session: FIRST, folder: `${ROOT_A}/new-folder` };
    }

    function retire(made: OperationHarness, member: Member): void {
      const agent = made.agents.get(FIRST)!;
      if (member === "model") {
        agent.model.firstCall = { kind: "value", value: MODEL, retired: true };
      } else if (member === "location") {
        agent.location.firstCall = {
          kind: "value",
          value: { machine: MACHINE, folder: `${ROOT_A}/old` },
          retired: true,
        };
      } else {
        agent.main.firstCall = { kind: "value", value: "1", retired: true };
      }
    }

    function changeDuringFirstListener(made: OperationHarness, member: Member): void {
      const agent = made.agents.get(FIRST)!;
      if (member === "model") {
        agent.model.afterFirst = () => {
          agent.model.publish({ kind: "value", value: OTHER_MODEL, retired: false });
        };
      } else if (member === "location") {
        agent.location.afterFirst = () => {
          agent.location.publish({
            kind: "value",
            value: { machine: MACHINE, folder: `${ROOT_A}/changed` },
            retired: false,
          });
        };
      } else {
        agent.main.afterFirst = () => {
          agent.main.publish({ kind: "value", value: "2", retired: false });
        };
      }
    }

    it.each(
      memberCases.flatMap(([member, operation]) =>
        (["failed", "retired", "closed"] as const).map((outcome) => ({
          member,
          operation,
          outcome,
        })),
      ),
    )(
      "uses the first $member listener for $operation on $outcome instead of its retained value",
      async ({ member, operation, outcome }) => {
        const made = enableHarness(MODEL, null);
        const watch = watchFor(made, member);
        const cause = new Error(`synthetic ${member} ${outcome}`);
        if (outcome === "failed") {
          watch.firstCall = { kind: "failed", error: cause, retired: false };
        } else if (outcome === "retired") {
          retire(made, member);
        } else {
          watch.closeOnStart = true;
        }
        const error = await refusal(made.run(requestFor(operation)));
        if (outcome === "failed") expectActualCause(error, cause);
        expectNoMutation(made);
        expect(watch.active).toBe(0);
        expect(watch.stops).toBeGreaterThan(0);
        await made.expectClosed();
      },
    );

    it.each(memberCases)(
      "refuses a %s change during %s after the first listener and closes nested watches",
      async (member, operation) => {
        const made = enableHarness(MODEL, null);
        changeDuringFirstListener(made, member);
        await refusal(made.run(requestFor(operation)));
        expectNoMutation(made);
        const agent = made.agents.get(FIRST)!;
        expect(agent.state.stops).toBeGreaterThan(0);
        expect(agent.model.stops).toBeGreaterThan(0);
        await made.expectClosed();
      },
    );

    it.each(
      memberCases.flatMap(([member, operation]) =>
        (["failed", "ended"] as const).map((kind) => ({ member, operation, kind })),
      ),
    )(
      "uses the first $member reference-state listener for $operation on $kind instead of retained live state",
      async ({ member, operation, kind }) => {
        const made = enableHarness(MODEL, null);
        const agent = made.agents.get(FIRST)!;
        const cause = new Error(`synthetic ${member} reference ${kind}`);
        const preceding = member === "model" ? 0 : member === "location" ? 1 : 2;
        const precedingCalls = Array.from({ length: preceding }, (): OpCall<OperationRefState> => ({
          kind: "value",
          value: LIVE_STATE,
          retired: false,
        }));
        agent.state.firstCalls.push(
          ...precedingCalls,
          kind === "failed"
            ? { kind: "failed", error: cause, retired: false }
            : {
                kind: "value",
                value: { kind: "ended", error: cause },
                retired: false,
              },
        );
        const error = await refusal(made.run(requestFor(operation)));
        expectActualCause(error, cause);
        expectNoMutation(made);
        expect(agent.state.active).toBe(0);
        expect(agent.state.stops).toBeGreaterThan(0);
        await made.expectClosed();
      },
    );

    it.each(memberCases)(
      "stops a late losing %s open after the %s deadline",
      async (member, operation) => {
        vi.useFakeTimers();
        const made = enableHarness(MODEL, null);
        const watch = watchFor(made, member);
        const gate = operationGate();
        watch.openGate = gate.promise;
        const pending = made.run(requestFor(operation));
        const rejection = refusal(pending);
        try {
          await vi.advanceTimersByTimeAsync(60_000);
          expect((await rejection).message).toBe("socket operation timed out after 60000 ms");
        } finally {
          vi.useRealTimers();
        }
        gate.release();
        await vi.waitFor(() => expect(watch.stops).toBe(1), WAIT);
        expect(watch.active).toBe(0);
        expectNoMutation(made);
        await made.expectClosed();
      },
    );

    it("bounds a model open that never arrives without claiming to stop its underlying work", async () => {
      vi.useFakeTimers();
      const made = enableHarness(MODEL, null);
      const model = watchFor(made, "model");
      model.openGate = new Promise<void>(() => undefined);
      const pending = made.run(enableRequest());
      const rejection = refusal(pending);
      try {
        await vi.advanceTimersByTimeAsync(60_000);
        expect((await rejection).message).toBe("socket operation timed out after 60000 ms");
      } finally {
        vi.useRealTimers();
      }
      // No handle arrived to stop or await. Other acquired watches still close.
      expect(model.stops).toBe(0);
      expectNoMutation(made);
      await made.expectClosed();
    });

    it("awaits a nested location watch stop before moveLocation", async () => {
      const made = enableHarness(MODEL, null);
      const agent = made.agents.get(FIRST)!;
      const gate = operationGate();
      agent.location.stopGate = gate.promise;
      let settled = false;
      const pending = made.run({
        op: "move",
        session: FIRST,
        folder: `${ROOT_A}/new-folder`,
      });
      void pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await vi.waitFor(() => expect(agent.location.stopCalled).toBeGreaterThan(0), WAIT);
      expect(settled).toBe(false);
      expect(made.moveInputs).toEqual([]);
      gate.release();
      await expect(pending).resolves.toEqual({});
      expect(made.moveInputs).toHaveLength(1);
      expect(agent.location.stops).toBeGreaterThan(0);
      expect(agent.main.stops).toBeGreaterThan(0);
      expect(agent.model.stops).toBeGreaterThan(0);
      expect(agent.state.stops).toBeGreaterThan(0);
      await made.expectClosed();
    });
  });

  describe("current Workspace.info operation watches", () => {
    const infoOperations = ["list", "archive"] as const;
    type InfoOperation = (typeof infoOperations)[number];
    const validInfo: WorkspaceInfo = { present: true, parent: "project-a", name: "retained" };
    const validInfoCall: OpCall<unknown> = {
      kind: "value",
      value: validInfo,
      retired: false,
    };
    const liveReferenceCall: OpCall<OperationRefState> = {
      kind: "value",
      value: LIVE_STATE,
      retired: false,
    };

    function requestFor(operation: InfoOperation): Record<string, unknown> {
      return operation === "list"
        ? { op: "list", sessions: [FIRST] }
        : { op: "archive", session: FIRST };
    }

    function fixtureFor(operation: InfoOperation) {
      const made = sessionHarness("enabled", { model: MODEL });
      return { made, fixture: made.duplicateProject(FIRST), operation };
    }

    const infoTargets = [
      ["list", "only"],
      ["archive", "initial"],
      ["archive", "parent"],
    ] as const;
    type InfoRead = (typeof infoTargets)[number][1];

    function queueValue(
      fixture: DuplicateFixture,
      operation: InfoOperation,
      read: InfoRead,
      value: unknown,
    ): void {
      if (operation === "archive" && read === "parent") {
        fixture.info.firstCalls.push(validInfoCall);
      }
      fixture.info.firstCalls.push({ kind: "value", value, retired: false });
    }

    function expectInfoError(error: Error, detail: string, label = "Workspace.info"): void {
      expect(error).not.toBeInstanceOf(TypeError);
      expect(error.message).toContain(`session ${FIRST}`);
      expect(error.message).toContain("Workspace info");
      expect(error.message, label).toContain(detail);
    }

    async function expectNoInfoMutation(
      made: OperationHarness,
      fixture: DuplicateFixture,
    ): Promise<void> {
      expect(made.archiveInputs).toEqual([]);
      expect(made.moveInputs).toEqual([]);
      expect(made.renameInputs).toEqual([]);
      expect(fixture.info.active).toBe(0);
      expect(fixture.workspaceState.active).toBe(0);
      await made.expectClosed();
    }

    it.each(
      infoOperations.flatMap((operation) =>
        (["failed", "reference-failed", "retired", "closed", "ended", "changed"] as const).map(
          (outcome) => ({ operation, outcome }),
        ),
      ),
    )(
      "refuses $outcome Workspace.info before $operation mutation or success",
      async ({ operation, outcome }) => {
        const { made, fixture } = fixtureFor(operation);
        const cause = new Error(`synthetic info ${operation} ${outcome}`);
        if (outcome === "failed" || outcome === "retired") {
          if (operation === "archive") fixture.info.firstCalls.push(validInfoCall);
          fixture.info.firstCalls.push(
            outcome === "failed"
              ? { kind: "failed", error: cause, retired: false }
              : { kind: "value", value: validInfo, retired: true },
          );
        } else if (outcome === "closed") {
          // Archive's second info watch selects the parent after its working check.
          fixture.info.closeOnStart = operation === "archive" ? 2 : true;
        } else if (outcome === "reference-failed" || outcome === "ended") {
          if (operation === "archive") {
            fixture.workspaceState.firstCalls.push(liveReferenceCall);
          }
          fixture.workspaceState.firstCalls.push(
            outcome === "reference-failed"
              ? { kind: "failed", error: cause, retired: false }
              : {
                  kind: "value",
                  value: { kind: "ended", error: cause },
                  retired: false,
                },
          );
        } else {
          let opens = 0;
          fixture.info.afterFirst = () => {
            opens += 1;
            if (operation === "list" || opens === 2) {
              fixture.info.publish({
                kind: "value",
                value: { present: true, parent: "project-b", name: "changed" },
                retired: false,
              });
            }
          };
        }
        const error = await refusal(made.run(requestFor(operation)));
        expect(error.message).toContain("Workspace info");
        if (outcome === "failed" || outcome === "reference-failed" || outcome === "ended") {
          expectImmediateCause(error, cause);
        }
        expect(made.archiveInputs).toEqual([]);
        expect(made.moveInputs).toEqual([]);
        expect(made.renameInputs).toEqual([]);
        expect(fixture.info.active).toBe(0);
        expect(fixture.workspaceState.active).toBe(0);
        await made.expectClosed();
      },
    );

    const malformedInfo: {
      readonly label: string;
      readonly value: unknown;
      readonly detail: string;
    }[] = [
      { label: "missing value", value: undefined, detail: "expected an object" },
      { label: "null value", value: null, detail: "expected an object" },
      { label: "array value", value: [], detail: "expected an object" },
      { label: "scalar value", value: "bad", detail: "expected an object" },
      { label: "missing fields", value: {}, detail: "present must be a boolean" },
      {
        label: "inherited fields",
        value: Object.create({ present: true, parent: "project-a", name: "inherited" }) as unknown,
        detail: "present must be a boolean",
      },
      {
        label: "inherited parent with own present and name",
        value: Object.assign(Object.create({ parent: "project-a" }), {
          present: true,
          name: "synthetic",
        }) as unknown,
        detail: "parent must be null or a valid workspace ID",
      },
      {
        label: "inherited name with own present and parent",
        value: Object.assign(Object.create({ name: "inherited" }), {
          present: true,
          parent: "project-a",
        }) as unknown,
        detail: "name must be null or a string",
      },
      {
        label: "missing parent",
        value: { present: true, name: "synthetic" },
        detail: "parent must be null or a valid workspace ID",
      },
      {
        label: "missing name",
        value: { present: true, parent: "project-a" },
        detail: "name must be null or a string",
      },
      {
        label: "wrong present type",
        value: { present: "yes", parent: "project-a", name: "synthetic" },
        detail: "present must be a boolean",
      },
      {
        label: "wrong parent type",
        value: { present: true, parent: 7, name: "synthetic" },
        detail: "parent must be null or a valid workspace ID",
      },
      {
        label: "array parent",
        value: { present: true, parent: [], name: "synthetic" },
        detail: "parent must be null or a valid workspace ID",
      },
      {
        label: "empty parent",
        value: { present: true, parent: "", name: "synthetic" },
        detail: "parent must be null or a valid workspace ID",
      },
      {
        label: "wrong name type",
        value: { present: true, parent: "project-a", name: 7 },
        detail: "name must be null or a string",
      },
      {
        label: "array name",
        value: { present: true, parent: "project-a", name: [] },
        detail: "name must be null or a string",
      },
      {
        label: "non-present live info",
        value: { present: false, parent: null, name: null },
        detail: "missing or not present",
      },
    ];

    it.each(
      infoTargets.flatMap(([operation, read]) =>
        malformedInfo.map(({ label, value, detail }) => ({
          operation,
          read,
          label,
          value,
          detail,
        })),
      ),
    )(
      "refuses $label Workspace.info on $operation $read read with clear errors and no mutation",
      async ({ operation, read, label, value, detail }) => {
        const { made, fixture } = fixtureFor(operation);
        queueValue(fixture, operation, read, value);
        const error = await refusal(made.run(requestFor(operation)));
        expectInfoError(error, detail, label);
        await expectNoInfoMutation(made, fixture);
      },
    );

    it("accepts a present listed workspace with null parent and name", async () => {
      const { made, fixture } = fixtureFor("list");
      queueValue(fixture, "list", "only", { present: true, parent: null, name: null });
      await expect(made.run(requestFor("list"))).resolves.toEqual({
        sessions: [{ name: null, session: FIRST, state: "idle" }],
      });
      expect(fixture.info.active).toBe(0);
      await made.expectClosed();
    });

    it.each(["initial", "parent"] as const)(
      "refuses a null archive parent on the %s read before mutation",
      async (read) => {
        const { made, fixture } = fixtureFor("archive");
        queueValue(fixture, "archive", read, { present: true, parent: null, name: null });
        const error = await refusal(made.run(requestFor("archive")));
        expectInfoError(error, "has no parent");
        await expectNoInfoMutation(made, fixture);
      },
    );

    it("refuses a valid parent change between archive reads", async () => {
      const { made, fixture } = fixtureFor("archive");
      queueValue(fixture, "archive", "parent", {
        present: true,
        parent: "project-b",
        name: "changed",
      });
      const error = await refusal(made.run(requestFor("archive")));
      expectInfoError(error, "parent changed before archive");
      expect(made.workspaceReads).not.toContain("project-b");
      await expectNoInfoMutation(made, fixture);
    });

    it("refuses a parent publication during parent-reference acquisition", async () => {
      const { made, fixture } = fixtureFor("archive");
      let published = false;
      made.afterGet = (token, params) => {
        if (token === "Workspace" && params.workspace === "project-a" && !published) {
          published = true;
          fixture.info.publish({
            kind: "value",
            value: { present: true, parent: "project-b", name: "changed" },
            retired: false,
          });
        }
      };
      const error = await refusal(made.run(requestFor("archive")));
      expect(published).toBe(true);
      expectInfoError(error, "changed");
      await expectNoInfoMutation(made, fixture);
    });

    it("revalidates an in-place parent change after parent-reference acquisition", async () => {
      const { made, fixture } = fixtureFor("archive");
      const changing = { present: true, parent: "project-a", name: "retained" };
      queueValue(fixture, "archive", "parent", changing);
      made.afterGet = (token, params) => {
        if (token === "Workspace" && params.workspace === "project-a") {
          // Synthetic in-place mutation isolates the post-await validator from watch invalidation.
          changing.parent = "project-b";
        }
      };
      const error = await refusal(made.run(requestFor("archive")));
      expectInfoError(error, "parent changed before archive");
      await expectNoInfoMutation(made, fixture);
    });

    it.each(infoOperations)(
      "reads current info for %s and stops its member and reference watches after awaits",
      async (operation) => {
        const { made, fixture } = fixtureFor(operation);
        await expect(made.run(requestFor(operation))).resolves.toBeDefined();
        expect(fixture.info.stops).toBeGreaterThan(0);
        expect(fixture.workspaceState.stops).toBeGreaterThan(0);
        if (operation === "archive") {
          // The validated parent and acquired move reference are reused after both info watches close.
          // An external writer can still change the parent before archiveWorkspace; atomic check/mutate
          // behaviour is not claimed.
          expect(fixture.info.stops).toBe(2);
          expect(fixture.workspaceState.stops).toBe(2);
          expect(made.workspaceReads.filter((workspace) => workspace === "project-a")).toHaveLength(
            1,
          );
          expect(made.archiveActiveWatches).toEqual([0]);
          expect(made.archiveInputs).toEqual([
            { workspace: FIRST, archived: true, parent: "project-a" },
          ]);
        }
        await made.expectClosed();
      },
    );

    it.each(infoOperations)(
      "stops a late losing Workspace.info open after the %s deadline",
      async (operation) => {
        vi.useFakeTimers();
        const { made, fixture } = fixtureFor(operation);
        const gate = operationGate();
        if (operation === "archive") fixture.info.openGates.push(Promise.resolve());
        fixture.info.openGates.push(gate.promise);
        const pending = made.run(requestFor(operation));
        const rejection = refusal(pending);
        try {
          await vi.advanceTimersByTimeAsync(60_000);
          expect((await rejection).message).toBe("socket operation timed out after 60000 ms");
        } finally {
          vi.useRealTimers();
          gate.release();
        }
        await vi.waitFor(
          () => expect(fixture.info.stops).toBe(operation === "archive" ? 2 : 1),
          WAIT,
        );
        expect(fixture.info.active).toBe(0);
        expect(made.archiveInputs).toEqual([]);
        await made.expectClosed();
      },
    );
  });

  // q11 explicitly accepts restore mutation before AgentKind discovery and verification. These
  // cases do not claim atomic restore, zero-mutation AgentKind preflight or complete cancellation.
  it.each(["failed", "ended"] as const)(
    "allows restore mutation before %s AgentKind verification and refuses later use",
    async (kind) => {
      const cause = new Error(`restore ${kind}`);
      const made = sessionHarness("enabled", { archived: true, model: MODEL });
      setAgentFailure(made, kind, cause);

      await expectQ11RestoreFailure(made, cause);
    },
  );

  it.each(["failed", "ended"] as const)(
    "allows restore mutation before %s AgentKind discovery between awaits",
    async (kind) => {
      const cause = new Error(`restore between ${kind}`);
      const made = sessionHarness("enabled", { archived: true, model: MODEL });
      made.afterGet = (token) => {
        if (token === "root-contract") setAgentFailure(made, kind, cause);
      };

      await expectQ11RestoreFailure(made, cause);
    },
  );

  it("create applies requested model and thinking to pending metadata", async () => {
    const preset: Model = {
      provider: "preset-provider",
      model: "preset-model",
      thinking: "high",
    };
    const offered: Model = {
      provider: "offered-provider",
      model: "offered-model",
      thinking: "low",
    };
    const create = async (thinking?: string): Promise<OperationHarness> => {
      const made = harness();
      made.addProject("synthetic-project", "project-a", FOLDER_A, preset);
      made.offeredModel = offered;

      await expect(
        made.run(
          createRequest({
            model: `${offered.provider}/${offered.model}`,
            ...(thinking === undefined ? {} : { thinking }),
          }),
        ),
      ).resolves.toEqual({ session: FIRST, deferred: true });
      expect(made.creationInputs[0]).toMatchObject({ model: null });
      return made;
    };

    const explicit = await create("medium");
    expect(explicit.metadata.get(FIRST)?.model.value).toEqual({
      provider: offered.provider,
      model: offered.model,
      thinking: "medium",
    });
    const inherited = await create();
    expect(inherited.metadata.get(FIRST)?.model.value).toEqual({
      provider: offered.provider,
      model: offered.model,
      thinking: preset.thinking,
    });
  });

  it("refuses a pending root readback mismatch and cleans up the session", async () => {
    const made = harness();
    made.addProject("synthetic-project", "project-a", FOLDER_A);
    let changed = false;
    made.afterGet = (token) => {
      if (token === "ThingsList" && !changed) {
        changed = true;
        made.metadata.get(FIRST)!.root.value = ROOT_B;
      }
    };

    await expect(made.run(createRequest())).rejects.toThrow(
      "Coordination Kit root metadata was not confirmed",
    );
    expect(changed).toBe(true);
    expect(made.calls).toContain(`archive:${FIRST}:true`);
    await made.expectClosed();
  });

  it("refuses a pending model readback mismatch and cleans up the session", async () => {
    const made = harness();
    made.addProject("synthetic-project", "project-a", FOLDER_A);
    let changed = false;
    made.afterGet = (token) => {
      if (token === "ThingsList" && !changed) {
        changed = true;
        made.metadata.get(FIRST)!.model.value = OTHER_MODEL;
      }
    };

    await expect(made.run(createRequest())).rejects.toThrow(
      "Coordination Kit root metadata was not confirmed",
    );
    expect(changed).toBe(true);
    expect(made.calls).toContain(`archive:${FIRST}:true`);
    await made.expectClosed();
  });

  it("creates in an existing project before writing pending metadata, without an ok envelope", async () => {
    const made = harness();
    made.addProject("synthetic-project", "project-a", FOLDER_A);

    await expect(made.run(createRequest())).resolves.toEqual({ session: FIRST, deferred: true });
    expect(made.calls).toEqual(["makeSession", "makeThing"]);
    expect(made.metadata.get(FIRST)?.model.value).toEqual(MODEL);
  });

  it("creates a new project, then its session, then pending metadata", async () => {
    const made = harness();

    await expect(made.run(createRequest())).resolves.toEqual({ session: FIRST, deferred: true });
    expect(made.calls).toEqual(["makeProject", "makeSession", "makeThing"]);
    expect(made.creationInputs[0]).toMatchObject({ folder: FOLDER_A });
  });

  it("keeps creation deferred until a separate enable request", async () => {
    const made = harness();
    made.addProject("synthetic-project", "project-a", FOLDER_A);

    await expect(made.run(createRequest())).resolves.toEqual({ session: FIRST, deferred: true });
    expect(made.calls).not.toContain("setModel");
    expect(made.calls).not.toContain("markEnabled");
    made.addAgent(FIRST, null);

    await expect(made.run(enableRequest())).resolves.toEqual({});
    expect(made.calls).toEqual(["makeSession", "makeThing", "setModel", "markEnabled"]);
  });

  it("refuses an existing root A project with a create folder in root B before creation", async () => {
    const made = harness();
    made.addProject("synthetic-project", "project-a", FOLDER_A);

    await expect(made.run(createRequest({ folder: FOLDER_B }))).rejects.toThrow(
      /does not match|root/,
    );
    expect(made.creationCount).toBe(0);
  });

  it("accepts a same-root subfolder for an existing project", async () => {
    const made = harness();
    made.addProject("synthetic-project", "project-a", FOLDER_A);
    const folder = `${ROOT_A}/project/subfolder`;

    await expect(made.run(createRequest({ folder }))).resolves.toEqual({
      session: FIRST,
      deferred: true,
    });
    expect(made.creationCount).toBe(1);
    expect(made.creationInputs[0]).toMatchObject({ location: { location: { folder } } });
  });

  it.each(["missing", "noncanonical", "failed"] as const)(
    "refuses a %s create-folder root lookup with zero Project/Session creations",
    async (mode) => {
      const made = harness();
      made.addProject("synthetic-project", "project-a", FOLDER_A);
      const folders = {
        missing: "/missing/folder",
        noncanonical: "/noncanonical/folder",
        failed: "/failure/folder",
      };
      if (mode === "noncanonical") {
        const rootFor = made.rootFor;
        made.rootFor = (folder) =>
          folder === "/noncanonical/folder" ? "/noncanonical/root" : rootFor(folder);
      }

      await expect(made.run(createRequest({ folder: folders[mode] }))).rejects.toThrow();
      expect(made.creationCount).toBe(0);
    },
  );

  // Nested missing-parent behaviour is separate. These alias cases do not claim symlink-race
  // atomicity or protection against a destination changing between lookup and mutation.
  it.each(["folder", "projectFolder"] as const)(
    "refuses an outside canonical alias for create %s before creation",
    async (field) => {
      const made = harness();
      made.canonicalFolderFor = (folder) => (folder === ALIAS_OUTSIDE ? CANONICAL_OUTSIDE : folder);
      const request =
        field === "folder" ? { folder: ALIAS_OUTSIDE } : { projectFolder: ALIAS_OUTSIDE };

      await expect(made.run(createRequest(request))).rejects.toThrow(/does not match|root/);
      expect(made.creationCount).toBe(0);
      expect(made.canonicalFolderLookups).toContain(ALIAS_OUTSIDE);
    },
  );

  it("passes exact canonical destinations to accepted Project and SessionWorkspace makes", async () => {
    const made = harness();
    made.canonicalFolderFor = (folder) => {
      if (folder === ALIAS_CREATE) return CANONICAL_CREATE;
      if (folder === ALIAS_PROJECT) return CANONICAL_PROJECT;
      return folder;
    };

    await expect(
      made.run(createRequest({ folder: ALIAS_CREATE, projectFolder: ALIAS_PROJECT })),
    ).resolves.toEqual({ session: FIRST, deferred: true });
    expect(made.creationCount).toBe(2);
    expect(made.creationInputs[0]).toMatchObject({ folder: CANONICAL_PROJECT });
    expect(made.creationInputs[1]).toMatchObject({
      location: { location: { folder: CANONICAL_CREATE } },
    });
    expect(JSON.stringify(made.creationInputs)).not.toContain(ALIAS_CREATE);
    expect(JSON.stringify(made.creationInputs)).not.toContain(ALIAS_PROJECT);
    expect(made.canonicalFolderLookups).toContain(ALIAS_CREATE);
    expect(made.canonicalFolderLookups).toContain(ALIAS_PROJECT);
  });

  it("refuses an outside canonical alias for move before moveLocation", async () => {
    const made = enableHarness(MODEL, null);
    made.canonicalFolderFor = (folder) => (folder === ALIAS_OUTSIDE ? CANONICAL_OUTSIDE : folder);

    await expect(made.run({ op: "move", session: FIRST, folder: ALIAS_OUTSIDE })).rejects.toThrow(
      REMOVAL_GUIDANCE,
    );
    expect(made.moveInputs).toEqual([]);
    expect(made.canonicalFolderLookups).toContain(ALIAS_OUTSIDE);
  });

  it("passes the exact canonical destination to an accepted move", async () => {
    const made = enableHarness(MODEL, null);
    made.canonicalFolderFor = (folder) => (folder === ALIAS_MOVE ? CANONICAL_MOVE : folder);

    await expect(made.run({ op: "move", session: FIRST, folder: ALIAS_MOVE })).resolves.toEqual({});
    expect(made.moveInputs[0]).toMatchObject({
      location: { folder: CANONICAL_MOVE, machine: MACHINE },
    });
    expect(made.canonicalFolderLookups).toContain(ALIAS_MOVE);
  });

  it("accepts an already canonical same-root subfolder", async () => {
    const made = enableHarness(MODEL, null);

    await expect(made.run({ op: "move", session: FIRST, folder: CANONICAL_MOVE })).resolves.toEqual(
      {},
    );
    expect(made.moveInputs[0]).toMatchObject({
      location: { folder: CANONICAL_MOVE, machine: MACHINE },
    });
    expect(made.canonicalFolderLookups).toContain(CANONICAL_MOVE);
  });

  it("compares a current-location alias by its canonical destination for early return", async () => {
    const made = enableHarness(MODEL, null);
    const agent = made.agents.get(FIRST)!;
    agent.location.value = { machine: MACHINE, folder: ALIAS_MOVE };
    made.canonicalFolderFor = (folder) => (folder === ALIAS_MOVE ? CANONICAL_MOVE : folder);

    await expect(made.run({ op: "move", session: FIRST, folder: CANONICAL_MOVE })).resolves.toEqual(
      {},
    );
    expect(made.moveInputs).toEqual([]);
    expect(made.canonicalFolderLookups).toContain(ALIAS_MOVE);
  });

  it("uses a fresh owner-principal context for public duplicate reads", async () => {
    const made = harness();
    made.addProject("synthetic-project", "project-a", FOLDER_A);
    const principal = { kind: "person", person: OWNER_PERSON, name: OWNER_NAME };

    await expect(made.run(createRequest())).resolves.toEqual({ session: FIRST, deferred: true });
    expect(made.ownerContexts).toHaveLength(1);
    expect(made.ownerContexts[0]).not.toBe(made.context);
    expect(made.ownerContexts[0]?.principal).toEqual(principal);
    expect(made.ownerReads.map((read) => read.token)).toEqual(["Workspace", "ArchivedList"]);
    for (const read of made.ownerReads) expect(read.principal).toEqual(principal);
    const fixture = made.duplicateProject("project-a");
    expect(fixture.children.stops).toBeGreaterThan(0);
    expect(fixture.archived.stops).toBeGreaterThan(0);
    expect(fixture.workspaceState.stops).toBeGreaterThan(0);
    expect(fixture.archivedState.stops).toBeGreaterThan(0);
    await made.expectClosed();
  });

  async function expectRefusedBeforeCreation(
    made: OperationHarness,
    expected: string | RegExp,
  ): Promise<void> {
    await expect(made.run(createRequest())).rejects.toThrow(expected);
    expect(made.calls.some((call) => call.startsWith("make"))).toBe(false);
  }

  function archivedPage(made: OperationHarness): DuplicateFixture {
    made.addProject("synthetic-project", "project-a", FOLDER_A);
    const fixture = made.duplicateProject("project-a");
    fixture.archived.value = { rows: [], moreAfter: true };
    return fixture;
  }

  // Duplicate checking and creation are separate host calls. External writers can race them;
  // these cases do not claim atomicity or complete uniqueness.
  it.each(["live", "archived"] as const)(
    "refuses a %s duplicate session name before creation",
    async (where) => {
      const made = harness();
      made.addProject("synthetic-project", "project-a", FOLDER_A);
      const fixture = made.duplicateProject("project-a");
      if (where === "live") {
        fixture.children.value = {
          rows: [liveChild("synthetic-session")],
          moreAfter: false,
        };
      } else {
        fixture.archived.value = {
          rows: [archivedChild("project-a", "synthetic-session")],
          moreAfter: false,
        };
      }

      await expectRefusedBeforeCreation(made, "already exists");
      expect(made.ownerReads.map((read) => read.token)).toEqual(
        where === "live" ? ["Workspace"] : ["Workspace", "ArchivedList"],
      );
    },
  );

  it("accepts archived advancement published before more resolves and finds a later duplicate", async () => {
    const made = harness();
    const fixture = archivedPage(made);
    fixture.more = async () => {
      fixture.archived.publish({
        kind: "value",
        value: {
          rows: [archivedChild("project-a", "synthetic-session")],
          moreAfter: false,
        },
        retired: false,
      });
    };

    await expectRefusedBeforeCreation(made, "already exists");
    expect(made.calls).toEqual(["archived:project-a:more"]);
  });

  it("refuses a failed archived listener call during advancement", async () => {
    const made = harness();
    const fixture = archivedPage(made);
    const cause = new Error("archived page failed");
    fixture.more = async () => {
      fixture.archived.publish({ kind: "failed", error: cause, retired: false });
    };

    const error = await refusal(made.run(createRequest()));
    expect(error.message).toContain("archived project children during validation failed");
    expectImmediateCause(error, cause);
    expect(made.calls.some((call) => call.startsWith("make"))).toBe(false);
  });

  it("refuses a retired archived listener call during advancement", async () => {
    const made = harness();
    const fixture = archivedPage(made);
    fixture.more = async () => {
      fixture.archived.publish({
        kind: "value",
        value: { rows: [], moreAfter: false },
        retired: true,
      });
    };

    await expectRefusedBeforeCreation(
      made,
      "archived project children during validation returned a retired value",
    );
  });

  it("refuses archived watch closure during advancement", async () => {
    const made = harness();
    const fixture = archivedPage(made);
    fixture.more = async () => {
      fixture.archived.publish({
        kind: "value",
        value: { rows: [], moreAfter: false },
        retired: false,
      });
      const handle = [...fixture.archived.handles][0];
      if (!handle) throw new Error("archived watch is absent");
      await handle.stop();
    };

    await expectRefusedBeforeCreation(made, /watch ended|not current/);
    await made.expectClosed();
  });

  it("refuses archived more that resolves without a new listener call", async () => {
    const made = harness();
    const fixture = archivedPage(made);
    fixture.more = async () => undefined;

    await expectRefusedBeforeCreation(
      made,
      "archived project children did not advance; lookup is incomplete",
    );
  });

  it("refuses archived more that publishes the same page object", async () => {
    const made = harness();
    const fixture = archivedPage(made);
    const repeated = fixture.archived.value;
    fixture.more = async () => {
      fixture.archived.publish({ kind: "value", value: repeated, retired: false });
    };

    await expectRefusedBeforeCreation(
      made,
      "archived project children did not advance; lookup is incomplete",
    );
    expect(fixture.archived.value).toBe(repeated);
  });

  it("skips an equal project name in another root and checks duplicates only in the target", async () => {
    const made = harness();
    made.addProject("synthetic-project", "project-b", FOLDER_B);
    made.addProject("synthetic-project", "project-a", FOLDER_A);
    made.duplicateProject("project-b").children.value = {
      rows: [liveChild("synthetic-session")],
      moreAfter: false,
    };
    made.duplicateProject("project-a");

    await expect(made.run(createRequest())).resolves.toEqual({ session: FIRST, deferred: true });
    expect(made.calls).toEqual(["makeSession", "makeThing"]);
    expect(made.ownerReads.map((read) => read.params.workspace)).toEqual([
      "project-a",
      "project-a",
    ]);
  });

  it.each(["folder", "scratch"] as const)(
    "skips a remote project %s before root lookup and creates on ThisDevice",
    async (kind) => {
      const made = harness();
      const remoteFolder = `/failure/remote-${kind}`;
      const rootFor = made.rootFor;
      made.rootFor = (folder) => {
        if (folder === remoteFolder) throw new Error("remote root lookup");
        return rootFor(folder);
      };
      made.addProject("synthetic-project", "project-remote", remoteFolder, MODEL, {
        kind,
        machine: "remote-machine",
      });
      made.addProject("synthetic-project", "project-a", FOLDER_A);

      await expect(made.run(createRequest())).resolves.toEqual({
        session: FIRST,
        deferred: true,
      });
      expect(made.creationCount).toBe(1);
      expect(made.rootLookups).not.toContain(remoteFolder);
      expect(made.ownerReads.map((read) => read.params.workspace)).toEqual([
        "project-a",
        "project-a",
      ]);
      expect(made.creationInputs[0]).toMatchObject({
        location: { location: { machine: MACHINE } },
      });
    },
  );

  // The following null and failed project roots are local to ThisDevice and still refuse.
  it.each(["null-location", "lookup-failure", "null-root", "root-failure", "canonical-failure"])(
    "refuses an unconfirmable existing-project lookup: %s",
    async (mode) => {
      const made = harness();
      const folder = mode === "null-location" ? null : FOLDER_A;
      made.addProject("synthetic-project", "project-a", folder);
      const project = made.projects[0]!;
      if (mode === "lookup-failure") project.lookupError = new Error("lookup failed");
      if (mode === "null-root" || mode === "root-failure") project.lookupError = undefined;
      const rootFor = made.rootFor;
      if (mode === "null-root") {
        made.rootFor = (folder) => (folder === FOLDER_A ? null : rootFor(folder));
      }
      if (mode === "root-failure") {
        made.rootFor = (folder) =>
          folder === FOLDER_A ? new Error("root lookup failed") : rootFor(folder);
      }
      if (mode === "canonical-failure") {
        made.rootFor = (folder) => (folder === FOLDER_A ? "/project-root" : rootFor(folder));
        made.canonicalFor = (root) => (root === ROOT_A ? ROOT_A : new Error("canonical failed"));
      }

      await expect(
        made.run(createRequest({ folder: `${ROOT_A}/create/folder` })),
      ).rejects.toThrow();
      expect(made.calls.some((call) => call.startsWith("make"))).toBe(false);
    },
  );

  it("refuses several projects matching the authoritative root as ambiguous", async () => {
    const made = harness();
    made.addProject("synthetic-project", "project-a", FOLDER_A);
    made.addProject("synthetic-project", "project-a-2", FOLDER_A);

    await expect(made.run(createRequest())).rejects.toThrow("several projects");
    expect(made.calls.some((call) => call.startsWith("make"))).toBe(false);
  });

  it.each(["mismatch", "null", "failure", "noncanonical"])(
    "refuses a new-project root %s before Project or Session creation",
    async (mode) => {
      const made = harness();
      const folders: Record<string, string> = {
        mismatch: FOLDER_B,
        null: "/unknown/folder",
        failure: "/failure/folder",
        noncanonical: "/noncanonical/folder",
      };
      if (mode === "noncanonical") {
        const rootFor = made.rootFor;
        made.rootFor = (folder) =>
          folder === "/noncanonical/folder" ? "/noncanonical/root" : rootFor(folder);
      }

      await expect(
        made.run(
          createRequest({
            folder: `${ROOT_A}/create/folder`,
            projectFolder: folders[mode],
          }),
        ),
      ).rejects.toThrow();
      expect(made.calls.some((call) => call.startsWith("make"))).toBe(false);
    },
  );

  it("refuses a missing authoritative workspaceRoot before host creation", async () => {
    const made = harness();
    const request = createRequest();
    delete request.workspaceRoot;

    await expect(made.run(request)).rejects.toThrow("workspaceRoot must be a non-empty string");
    expect(made.calls).toEqual([]);
  });

  it("reports an ordinary creation failure together with cleanup failure", async () => {
    const made = harness();
    made.addProject("synthetic-project", "project-a", FOLDER_A);
    made.makeThingError = new Error("metadata write failed");
    made.cleanupError = new Error("cleanup failed");

    await expect(made.run(createRequest())).rejects.toThrow(
      "metadata write failed; archiving the unconfirmed session also failed: cleanup failed",
    );
    expect(made.calls).toContain("archive:" + FIRST + ":true");
  });

  it("sets a pending null AgentKind model before marking metadata enabled", async () => {
    const made = enableHarness(null, MODEL);

    await expect(made.run(enableRequest())).resolves.toEqual({});
    expect(made.calls).toEqual(["setModel", "markEnabled"]);
    expect(made.agents.get(FIRST)?.model.value).toEqual(MODEL);
    expect(made.metadata.get(FIRST)?.model.value).toBeNull();
    await made.expectClosed();
  });

  it("only marks metadata when a pending AgentKind model already matches", async () => {
    const made = enableHarness(MODEL, MODEL);

    await expect(made.run(enableRequest())).resolves.toEqual({});
    expect(made.calls).toEqual(["markEnabled"]);
  });

  it("refuses a conflicting non-null AgentKind model before mutation", async () => {
    const made = enableHarness(OTHER_MODEL, MODEL);

    await expect(made.run(enableRequest())).rejects.toThrow("different AgentKind model");
    expect(made.calls).toEqual([]);
  });

  it.each(["failed", "ended"] as const)(
    "refuses direct retained %s AgentKind state before later watch helpers",
    async (kind) => {
      const made = enableHarness(MODEL, MODEL);
      const cause = new Error(`direct retained ${kind}`);
      const agent = made.agents.get(FIRST)!;
      agent.state.value = referenceFailure(kind, cause);
      let reads = 0;
      // Only the first direct check sees the failure. A mutant that skips it reaches live watches.
      agent.state.beforeRead = () => {
        reads += 1;
        if (reads === 2) agent.state.value = LIVE_STATE;
      };

      const error = await refusal(made.run(enableRequest()));
      expectImmediateCause(error, cause);
      expect(reads).toBe(1);
      expect(made.calls).toEqual([]);
      await made.expectClosed();
    },
  );

  it("treats cleared metadata with a non-null AgentKind model as an enabled no-op", async () => {
    const made = enableHarness(MODEL, null);

    await expect(made.run(enableRequest())).resolves.toEqual({});
    expect(made.calls).toEqual([]);
  });

  it("refuses cleared metadata with a null AgentKind model", async () => {
    const made = enableHarness(null, null);

    await expect(made.run(enableRequest())).rejects.toThrow(
      "enabled metadata but no AgentKind model",
    );
    expect(made.calls).toEqual([]);
  });

  it("does not automatically create or enable an unknown session", async () => {
    const made = harness();

    await expect(made.run(enableRequest())).rejects.toThrow(/Coordination Kit root|metadata/);
    expect(made.calls).toEqual([]);
  });

  // Visible rows remain caller-filtered and cannot prove that a hidden second root is absent.
  it.each([
    "missing",
    "empty",
    "stale",
    "failed",
    "loading",
    "paged",
    "reference-failed",
    "call-failed",
    "first-empty",
  ] as const)("refuses %s metadata without legacy fallback", async (mode) => {
    const made = enableHarness(MODEL, MODEL, mode);

    await expect(made.run(enableRequest())).rejects.toThrow(
      /Coordination Kit root|metadata|session/,
    );
    expect(made.calls).toEqual([]);
    await made.expectClosed();
  });

  it("uses the first current listener rows rather than retained empty rows", async () => {
    const made = enableHarness(MODEL, MODEL, "retained-empty");

    await expect(made.run(enableRequest())).resolves.toEqual({});
    expect(made.calls).toEqual(["markEnabled"]);
  });

  it("refuses later metadata invalidation and closes the watch", async () => {
    const made = enableHarness(MODEL, MODEL);
    const metadata = made.metadata.get(FIRST)!;
    let referenceReads = 0;
    metadata.referenceState.afterFirst = () => {
      referenceReads += 1;
      if (referenceReads === 2) {
        metadata.referenceState.publish({
          kind: "value",
          value: { kind: "live" },
          retired: false,
        });
      }
    };

    await expect(made.run(enableRequest())).rejects.toThrow(/changed during enable|not current/);
    expect(made.calls).toEqual([]);
    expect(metadata.reads).toBe(2);
    expect(referenceReads).toBe(2);
    await made.expectClosed();
  });

  it("refuses metadata watch closure during enable", async () => {
    const made = enableHarness(MODEL, MODEL);
    made.closeOnRead = 2;

    await expect(made.run(enableRequest())).rejects.toThrow(/watch ended|not current/);
    expect(made.calls).toEqual([]);
    await made.expectClosed();
  });

  // A refused list request may block the whole selection. No per-session isolation or new response
  // fields are expected.
  it.each(["pending", "missing", "empty", "malformed", "failed", "stale"] as const)(
    "refuses list with %s metadata instead of reporting idle or working",
    async (mode) => {
      const made = sessionHarness(mode, { model: MODEL, attention: "working" });

      await expect(made.run({ op: "list", sessions: [FIRST] })).rejects.toThrow(REMOVAL_GUIDANCE);
    },
  );

  it("refuses list for live enabled metadata with a null AgentKind model", async () => {
    const made = sessionHarness("enabled", { model: null });

    await expect(made.run({ op: "list", sessions: [FIRST] })).rejects.toThrow(REMOVAL_GUIDANCE);
  });

  it("reports archived state with enabled metadata and no live model", async () => {
    const made = sessionHarness("enabled", { archived: true, model: null });

    await expect(made.run({ op: "list", sessions: [FIRST] })).resolves.toEqual({
      sessions: [{ name: null, session: FIRST, state: "archived" }],
    });
  });

  it.each(["idle", "working"] as const)(
    "reports %s only with enabled metadata and a live AgentKind model",
    async (attention) => {
      const made = sessionHarness("enabled", { model: MODEL, attention });

      await expect(made.run({ op: "list", sessions: [FIRST] })).resolves.toEqual({
        sessions: [{ name: "synthetic-session", session: FIRST, state: attention }],
      });
      expect(made.agentReads).toBeGreaterThan(0);
    },
  );

  it("keeps unknown list IDs missing without reading metadata or AgentKind", async () => {
    const made = harness();

    await expect(made.run({ op: "list", sessions: [FORK] })).resolves.toEqual({
      sessions: [{ name: null, session: FORK, state: "missing" }],
    });
    expect(made.metadata.size).toBe(0);
    expect(made.agentReads).toBe(0);
  });

  it.each(["pending", "missing", "empty", "malformed"] as const)(
    "refuses restore with %s metadata before mutation and with removal guidance",
    async (mode) => {
      const made = sessionHarness(mode, { archived: true, model: MODEL });

      await expect(made.run({ op: "restore", session: FIRST })).rejects.toThrow(REMOVAL_GUIDANCE);
      expect(made.archiveInputs).toEqual([]);
      expect(made.sessions.get(FIRST)?.archived).toBe(true);
    },
  );

  it("restores valid enabled metadata and verifies the live AgentKind model", async () => {
    const made = sessionHarness("enabled", { archived: true, model: MODEL });

    await expect(made.run({ op: "restore", session: FIRST })).resolves.toEqual({});
    expect(made.archiveInputs).toEqual([
      { workspace: FIRST, archived: false, parent: "project-a" },
    ]);
    expect(made.sessions.get(FIRST)?.archived).toBe(false);
    expect(made.agentReads).toBeGreaterThan(0);
    expect(made.agents.get(FIRST)?.model.value).toEqual(MODEL);
  });

  it("refuses restore when the live AgentKind model is null", async () => {
    const made = sessionHarness("enabled", { archived: true, model: null });

    await expect(made.run({ op: "restore", session: FIRST })).rejects.toThrow(REMOVAL_GUIDANCE);
    expect(made.agentReads).toBeGreaterThan(0);
  });

  it.each(["paged", "missing"] as const)(
    "refuses enable marking with %s pagination before markEnabled",
    async (mode) => {
      const made = enableHarness(MODEL, MODEL);
      const fixture = made.metadata.get(FIRST)!;
      const row = metadataRow(FIRST);
      const page = (
        mode === "paged" ? { rows: [row], moreAfter: true } : { rows: [row] }
      ) as MetadataRows;
      fixture.list.firstCalls.push(
        {
          kind: "value",
          value: { rows: [row], moreAfter: false },
          retired: false,
        },
        { kind: "value", value: page, retired: false },
      );

      await expect(made.run(enableRequest())).rejects.toThrow();
      expect(made.calls).not.toContain("markEnabled");
      expect(fixture.model.value).toEqual(MODEL);
      await made.expectClosed();
    },
  );

  it.each(["pending", "missing", "malformed"] as const)(
    "refuses rename with %s metadata before mutation and with removal guidance",
    async (mode) => {
      const made = sessionHarness(mode, { model: MODEL });

      await expect(
        made.run({ op: "name", session: FIRST, name: "renamed-session" }),
      ).rejects.toThrow(REMOVAL_GUIDANCE);
      expect(made.renameInputs).toEqual([]);
    },
  );

  it("renames a session with valid enabled metadata", async () => {
    const made = sessionHarness("enabled", { model: MODEL });

    await expect(
      made.run({ op: "name", session: FIRST, name: "renamed-session" }),
    ).resolves.toEqual({});
    expect(made.renameInputs).toEqual([{ workspace: FIRST, name: "renamed-session" }]);
  });

  it.each(["pending", "missing", "malformed"] as const)(
    "refuses move with %s metadata before mutation and with removal guidance",
    async (mode) => {
      const made = sessionHarness(mode, { model: MODEL });

      await expect(
        made.run({ op: "move", session: FIRST, folder: `${ROOT_A}/project/subfolder` }),
      ).rejects.toThrow(REMOVAL_GUIDANCE);
      expect(made.moveInputs).toEqual([]);
    },
  );

  it("allows archive cleanup with malformed metadata", async () => {
    const made = sessionHarness("malformed", { model: MODEL });

    await expect(made.run({ op: "archive", session: FIRST })).resolves.toEqual({});
    expect(made.archiveInputs).toEqual([{ workspace: FIRST, archived: true, parent: "project-a" }]);
    expect(made.sessions.get(FIRST)?.archived).toBe(true);
  });

  it("moves a session to a same-root subfolder with its current conversation", async () => {
    const made = enableHarness(MODEL, null);
    const folder = `${ROOT_A}/project/subfolder`;

    await expect(made.run({ op: "move", session: FIRST, folder })).resolves.toEqual({});
    expect(made.calls).toEqual(["moveLocation"]);
    expect(made.moveInputs[0]).toMatchObject({
      conversation: "1",
      location: { folder, machine: MACHINE },
    });
  });

  it("refuses a cross-root move before mutation", async () => {
    const made = enableHarness(MODEL, null);

    await expect(made.run({ op: "move", session: FIRST, folder: FOLDER_B })).rejects.toThrow(
      /Permanently remove.*clean any registry membership.*recreate/,
    );
    expect(made.calls).toEqual([]);
    expect(made.moveInputs).toEqual([]);
  });

  it("refuses a move to an unconfirmed destination root before mutation", async () => {
    const made = enableHarness(MODEL, null);

    await expect(
      made.run({ op: "move", session: FIRST, folder: "/unknown/folder" }),
    ).rejects.toThrow("no confirmed Coordination Kit root");
    expect(made.moveInputs).toEqual([]);
  });

  function unusedContext(): OperationContext {
    return {
      abortSignal: undefined,
      principal: undefined,
      get: async () => {
        throw new Error("unexpected host get");
      },
    };
  }

  function countingHost(onRoot: () => void): OperationHost {
    return {
      root: async <T>(
        fn: (ctx: OperationContext) => Promise<T>,
        scoped: OperationContext,
        options?: OperationRootOptions,
      ): Promise<T> => {
        void options;
        onRoot();
        return fn(scoped);
      },
    };
  }

  it("does not reclassify an unknown operation", async () => {
    let roots = 0;

    await expect(
      runOperation(
        { op: "future" },
        countingHost(() => roots++),
        unusedContext(),
      ),
    ).rejects.toThrow("unknown op future");
    expect(roots).toBe(0);
  });

  // runSocketOperation does not serialize requests. serveSocket owns create/enable queueing;
  // these cases cover operation order and cancellation only where this internal seam permits.
  it("rejects an already-aborted caller before the host root starts", async () => {
    let roots = 0;
    const caller = new AbortController();
    caller.abort(new Error("pre-queued abort"));

    await expect(
      runOperation(
        enableRequest(),
        countingHost(() => roots++),
        unusedContext(),
        caller.signal,
      ),
    ).rejects.toThrow("pre-queued abort");
    expect(roots).toBe(0);
  });

  it("aborts active cooperative metadata work and closes its watches", async () => {
    const made = enableHarness(MODEL, MODEL, "reference-loading");
    const caller = new AbortController();
    const operation = made.run(enableRequest(), caller.signal);
    await vi.waitFor(() => expect(made.metadata.get(FIRST)?.referenceState.active).toBe(1), WAIT);
    const rejection = expect(operation).rejects.toThrow("active abort");

    caller.abort(new Error("active abort"));

    await rejection;
    expect(made.calls).toEqual([]);
    await made.expectClosed();
  });

  it("allows non-cooperative active creation work to commit after the waiter aborts", async () => {
    const made = harness();
    made.addProject("synthetic-project", "project-a", FOLDER_A);
    let release!: () => void;
    made.makeThingGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const caller = new AbortController();
    const operation = made.run(createRequest(), caller.signal);
    await vi.waitFor(() => expect(made.calls).toContain("makeThing"), WAIT);
    const rejection = expect(operation).rejects.toThrow("active abort");

    caller.abort(new Error("active abort"));
    await rejection;
    release();
    await Promise.allSettled(made.rootPromises);

    // Abortion settles the waiter and reaches cooperative calls, not arbitrary underlying work.
    // This is not a claim of complete cancellation or atomic rollback.
    expect(made.metadata.has(FIRST)).toBe(true);
  });

  it("enforces the 60-second operation deadline", async () => {
    vi.useFakeTimers();
    const made = enableHarness(MODEL, MODEL, "reference-loading");
    const operation = made.run(enableRequest());
    const rejection = expect(operation).rejects.toThrow(
      "socket operation timed out after 60000 ms",
    );

    await vi.advanceTimersByTimeAsync(60_000);

    await rejection;
    vi.useRealTimers();
    await made.expectClosed();
    expect(made.calls).toEqual([]);
  });
});
