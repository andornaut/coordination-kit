// The Pi extension as Pi loads it, with this process standing in for Pi: each session start
// connects to the wake service, a wake reaches the session as a user message, `/new` keeps the
// role session and a fork does not.
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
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

import { afterEach, describe, expect, it, vi } from "vitest";

interface Resolution {
  readonly cliModel: string;
  readonly modelRuntime: {
    readonly getModels: () => { readonly id: string; readonly provider: string }[];
    readonly hasConfiguredAuth: (provider: string) => boolean;
  };
}

/** Pi's own resolution of `--model`, which the contract container lacks. */
vi.mock("@earendil-works/pi-coding-agent", () => ({
  resolveCliModel: ({ cliModel, modelRuntime }: Resolution) => {
    const model = modelRuntime
      .getModels()
      .find((each) => modelRuntime.hasConfiguredAuth(each.provider) && each.id === cliModel);
    return model ? { model } : { error: `Model "${cliModel}" not found.` };
  },
}));

import coordinationKit from "../../../extensions/pi.ts";
import { PLUGIN_PROTOCOL } from "../../../extensions/pi-roam/protocol.ts";
import workspacePackage from "../../../package.json" with { type: "json" };
import { CLI, wakeService } from "../lib/adapter.ts";
import { workspaces } from "../lib/cases.ts";
import type { Workspace } from "../lib/workspace.ts";

const FIRST = "01900000-0000-7000-8000-0000000000a1";
const SECOND = "01900000-0000-7000-8000-0000000000a2";
const FORK = "01900000-0000-7000-8000-0000000000a3";
const CHILD = "01900000-0000-7000-8000-0000000000ff";
const WAIT = { interval: 50, timeout: 20_000 };

type Handler = (...args: unknown[]) => void;

/** One session's extension instance, as Pi creates one per session. */
class Pi {
  readonly handlers = new Map<string, Handler>();
  readonly sent: { text: string; options: unknown }[] = [];
  /** The model and thinking level that the extension set, and what it told the user. */
  readonly set: unknown[] = [];
  name: string | undefined;
  readonly isIdle = vi.fn(() => true);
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

  getSessionName(): string | undefined {
    return this.name;
  }

  setSessionName(name: string): void {
    this.name = name;
  }

  async setModel(model: { readonly id: string }): Promise<boolean> {
    this.set.push(model.id);
    return true;
  }

  setThinkingLevel(level: string): void {
    this.set.push(level);
  }

  /** Pi gives no previous session file after `/new` from a session without a turn. */
  start(reason: string): void {
    const ctx = {
      cwd: this.ws.coordinator,
      isIdle: this.isIdle,
      modelRegistry: {
        getAll: () => [{ id: "opus", provider: "anthropic" }],
        getProviderAuthStatus: () => ({ configured: true }),
      },
      sessionManager: { getSessionId: () => this.id },
      ui: { notify: (text: string) => this.set.push(text) },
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
    env: { ...ws.baseEnv(), COORDINATION_KIT_WORKSPACE: ws.coordinator, ...env },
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
    vi.stubEnv("COORDINATION_KIT_WORKSPACE", ws.coordinator);
    vi.stubEnv("COORDINATION_KIT_SERVICE_SOCKET", ws.baseEnv().COORDINATION_KIT_SERVICE_SOCKET);
    wakeService(ws);
    const address = `${ws.game}/tech`;
    cli(ws, ["session", "join", address, "--harness", "pi", "--conversation", FIRST]);
    const first = new Pi(ws, FIRST);
    sessions.push(first);
    vi.stubEnv("COORDINATION_KIT_PI_SESSION_ID", undefined);
    first.start("startup");
    const named = () => process.env.COORDINATION_KIT_PI_SESSION_ID;
    expect(named()).toBe(FIRST);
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
      `Run \`node ${CLI} --workspace ${ws.coordinator} msg list\`, act on ` +
      "requests within your authority and ask the user only for their decisions.";
    const wake = { options: { deliverAs: "steer" }, text };
    cli(ws, ["msg", "send", "--to", address, "--body", "one"]);
    await vi.waitFor(() => expect(first.sent).toEqual([wake]), WAIT);
    // The bash tool of a subagent gives its command the ID of the subagent.
    cli(ws, ["msg", "list"], { COORDINATION_KIT_PI_SESSION_ID: named()!, PI_SESSION_ID: CHILD });
    cli(ws, ["msg", "send", "--to", address, "--body", "two"]);
    await vi.waitFor(() => expect(first.sent).toEqual([wake, wake]), WAIT);
    // Pi refuses a message during /compact, so the wake waits for its end.
    cli(ws, ["msg", "list"], { PI_SESSION_ID: FIRST });
    first.handlers.get("session_before_compact")!({ reason: "manual" });
    first.isIdle.mockReturnValue(false);
    cli(ws, ["msg", "send", "--to", address, "--body", "three"]);
    await vi.waitFor(() => expect(first.isIdle).toHaveBeenCalled(), WAIT);
    expect(first.sent).toHaveLength(2);
    first.isIdle.mockReturnValue(true);
    await vi.waitFor(() => expect(first.sent).toEqual([wake, wake, wake]), WAIT);
    // It does not wait for the end of a turn.
    cli(ws, ["msg", "list"], { PI_SESSION_ID: FIRST });
    first.isIdle.mockReturnValue(false);
    first.handlers.get("agent_start")!();
    cli(ws, ["msg", "send", "--to", address, "--body", "four"]);
    await vi.waitFor(() => expect(first.sent).toHaveLength(4), WAIT);

    first.shutdown();
    const renewed = new Pi(ws, SECOND);
    sessions.push(renewed);
    renewed.start("new");
    expect(named()).toBe(SECOND);
    await vi.waitFor(
      () =>
        expect(session(ws, address)).toMatchObject({
          clearedFrom: [FIRST],
          conversation: SECOND,
          frontend: { ...proof, conversation: SECOND },
        }),
      WAIT,
    );
    // The new conversation gets the startup instructions, and Pi keeps its own model.
    await vi.waitFor(() => expect(renewed.sent).toHaveLength(1), WAIT);
    const read = cli(ws, ["msg", "list"], { PI_SESSION_ID: SECOND }) as {
      messages: { body: string }[];
    };
    // The first four are the messages from before it.
    expect(read.messages.slice(4).map(({ body }) => body)).toEqual([
      expect.stringMatching(/^This conversation replaced the session's earlier one\./u),
    ]);
    expect(renewed.set).toEqual([]);

    // A /resume of the conversation before /new brings the session back, without the instructions again.
    renewed.shutdown();
    const back = new Pi(ws, FIRST);
    sessions.push(back);
    back.start("resume");
    await vi.waitFor(
      () =>
        expect(session(ws, address)).toMatchObject({
          clearedFrom: [SECOND],
          conversation: FIRST,
          frontend: { ...proof, conversation: FIRST },
        }),
      WAIT,
    );
    expect(back.sent).toEqual([]);

    back.shutdown();
    const fork = new Pi(ws, FORK);
    sessions.push(fork);
    fork.start("fork");
    expect(named()).toBe(FORK);
    await vi.waitFor(
      () => expect(session(ws, address)).toMatchObject({ conversation: FIRST, frontend: null }),
      WAIT,
    );
  });

  it("gives the conversation after /new the configured model and effort", async () => {
    const ws = workspace();
    vi.stubEnv("COORDINATION_KIT_WORKSPACE", ws.coordinator);
    vi.stubEnv("COORDINATION_KIT_SERVICE_SOCKET", ws.baseEnv().COORDINATION_KIT_SERVICE_SOCKET);
    cli(ws, ["session", "join", `${ws.game}/tech`, "--harness", "pi", "--conversation", FIRST]);
    const path = join(ws.coordinator, "coordination-kit.json");
    const config = JSON.parse(readFileSync(path, "utf8")) as Record<string, object>;
    const configure = (model: string) => {
      const launch = { ...config.launch, harnesses: { pi: { effort: "high", model } } };
      writeFileSync(path, JSON.stringify({ ...config, launch }));
    };
    configure("opus");
    const first = new Pi(ws, FIRST);
    sessions.push(first);
    first.start("startup");
    first.name = "archie-tech";
    first.shutdown();
    const second = new Pi(ws, SECOND);
    sessions.push(second);
    second.start("new");
    await vi.waitFor(() => expect(second.set).toEqual(["opus", "high"]), WAIT);
    expect(first.set).toEqual([]);
    expect(second.name).toBe("archie-tech");

    configure("missing");
    const third = new Pi(ws, FORK);
    sessions.push(third);
    third.start("new");
    await vi.waitFor(
      () => expect(third.set).toEqual([expect.stringContaining('Model "missing" not found.')]),
      WAIT,
    );
  });
});

const MAX_REQUEST = 4 * 1024 * 1024;
/** What each reply has. Each release gives the plugin the version of the kit. */
const PLUGIN = { protocol: PLUGIN_PROTOCOL, version: workspacePackage.version };

type Converse = (
  connection: Socket,
  answer: (line: string, signal: AbortSignal) => Promise<object>,
) => void;

const PEER_NAMES = [
  "RequestInbox",
  "BACKGROUND_CONTEXT",
  "method",
  "obj",
  "Session",
  "SessionId",
  "str",
  "unknown",
  "contribute",
  "SelectionList",
  "sessionOf",
  "sleep",
  "until",
  "untilAborted",
  "withAbortSignal",
  "withTicks",
  "Workspace",
  "Project",
  "ThisDevice",
  "SessionModels",
  "makeWorkspace",
  "OneThing",
  "ServerRuntime",
  "Things",
  "ThingsList",
  "nearestDefaults",
  "AgentKind",
  "SessionControl",
  "SessionDefaultsKind",
  "SessionWorkspace",
] as const;

const dataModule = (source: string): string => `data:text/javascript,${encodeURIComponent(source)}`;
const RELAY_ERRORS_KEY = "coordination-kit.pi-extension.relayErrors";

const PEER_STUB = dataModule(`
export const plugin = () => ({
  id: (name) => name,
  remote: (name) => name,
  selection: (name) => ({ name }),
});
export function reportError(...args) {
  const errors = Reflect.get(globalThis, Symbol.for("${RELAY_ERRORS_KEY}"));
  if (errors !== undefined) errors.push(args);
}
${PEER_NAMES.map((name) => `export function ${name}() {}`).join("\n")}
`);

/** Load the real socket source without installing the peer that the contract container lacks. */
function loadConverse(): Converse {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      return specifier.startsWith("@earendil-works/pi-roam/")
        ? { shortCircuit: true, url: PEER_STUB }
        : nextResolve(specifier, context);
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

  setEncoding(): this {
    return this;
  }

  setTimeout(): this {
    return this;
  }

  resume(): this {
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
  const converse = loadConverse();

  it("rejects a newline in the chunk that crosses the limit", async () => {
    const connection = new Connection();
    const answer = vi.fn(async (line: string) => ({ ok: true, size: line.length }));
    converse(connection as unknown as Socket, answer);

    connection.emit("data", "x".repeat(MAX_REQUEST));
    expect(answer).not.toHaveBeenCalled();
    expect(connection.replies).toEqual([]);
    connection.emit("data", "x\n");

    expect(await reply(connection)).toEqual({
      error: "the request is too long",
      ok: false,
      ...PLUGIN,
    });
    expect(answer).not.toHaveBeenCalled();
  });

  it("accepts a newline at the exact boundary", async () => {
    const connection = new Connection();
    const answer = vi.fn(async (line: string) => ({ ok: true, size: line.length }));
    const line = "x".repeat(MAX_REQUEST);
    converse(connection as unknown as Socket, answer);

    connection.emit("data", `${line}\n`);

    expect(answer).toHaveBeenCalledTimes(1);
    expect(answer).toHaveBeenCalledWith(line, expect.any(AbortSignal));
    expect(await reply(connection)).toEqual({ ok: true, size: MAX_REQUEST, ...PLUGIN });
  });

  it("cancels the answer when the client ends the connection", () => {
    const connection = new Connection();
    const answer = vi.fn<Parameters<Converse>[1]>(() => new Promise<object>(() => {}));
    converse(connection as unknown as Socket, answer);

    connection.emit("data", "{}\n");
    const [, signal] = answer.mock.calls[0]!;
    expect(signal.aborted).toBe(false);
    connection.emit("close");
    expect(signal.aborted).toBe(true);
  });

  it("rejects an oversized unterminated request", async () => {
    const connection = new Connection();
    const answer = vi.fn(async (line: string) => ({ ok: true, size: line.length }));
    converse(connection as unknown as Socket, answer);

    connection.emit("data", "x".repeat(MAX_REQUEST + 1));

    expect(await reply(connection)).toEqual({
      error: "the request is too long",
      ok: false,
      ...PLUGIN,
    });
    expect(answer).not.toHaveBeenCalled();
  });
});

const RELAY_ROWS_KEY = "coordination-kit.pi-extension.relayRows";
const RELAY_ROWS = Symbol.for(RELAY_ROWS_KEY);
const RELAY_ERRORS = Symbol.for(RELAY_ERRORS_KEY);
const MACHINE = "synthetic-machine";
const RELAY_SOCKET_STUB = dataModule(`
export const Agents = {};
export const liveRows = async () => Reflect.get(globalThis, Symbol.for("${RELAY_ROWS_KEY}"));
`);
const CHORD_STUB = dataModule(`export function pluginFile() { return ""; }`);

type FindSessions = (
  known: ReadonlySet<string>,
  host: unknown,
  ctx: unknown,
  failures?: Map<string, string>,
) => Promise<{ live: Set<string>; roots: Map<string, string[]> }>;

type ControlledLocation = { machine: string; folder: string } | null | Error;

/** Load the relay with its rows stubbed, but with the real workspace-root lookup. */
function loadFindSessions(): FindSessions {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("@earendil-works/pi-roam/")) {
        return { shortCircuit: true, url: PEER_STUB };
      }
      if (specifier === "@earendil-works/chord/plugins") {
        return { shortCircuit: true, url: CHORD_STUB };
      }
      if (
        specifier === "./socket.ts" &&
        context.parentURL?.endsWith("/extensions/pi-roam/relay.ts")
      ) {
        return { shortCircuit: true, url: RELAY_SOCKET_STUB };
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    const load = createRequire(import.meta.url);
    const path = fileURLToPath(new URL("../../../extensions/pi-roam/relay.ts", import.meta.url));
    return (load(path) as { readonly findSessions: FindSessions }).findSessions;
  } finally {
    hooks.deregister();
  }
}

function relayHost(locations: ReadonlyMap<string, ControlledLocation>) {
  const server = {
    get: async (_token: unknown, params: Record<string, unknown>) => {
      if ("kind" in params) {
        return { thing: { value: MACHINE } };
      }
      const location = locations.get(String(params.thing));
      if (location instanceof Error) {
        throw location;
      }
      return { location: { value: location } };
    },
  };
  return {
    root: (callback: (server: unknown) => Promise<unknown>) => callback(server),
  };
}

function makeRoot(base: string, name: string) {
  const root = join(base, name);
  const location = join(root, "location");
  mkdirSync(location, { recursive: true });
  writeFileSync(join(root, "coordination-kit.json"), "{}\n");
  return { location, root };
}

describe("Pi Roam relay roots", () => {
  const findSessions = loadFindSessions();
  const directories: string[] = [];

  afterEach(() => {
    for (const path of directories.splice(0)) {
      rmSync(path, { force: true, recursive: true });
    }
    Reflect.set(globalThis, RELAY_ROWS, []);
    Reflect.set(globalThis, RELAY_ERRORS, []);
  });

  const temporaryFolder = (): string => {
    const path = mkdtempSync(join(tmpdir(), "ck-pi-relay-"));
    directories.push(path);
    return path;
  };

  const findWithFailures = (
    locations: ReadonlyMap<string, ControlledLocation>,
    failures: Map<string, string>,
    ...sessions: string[]
  ) => {
    Reflect.set(
      globalThis,
      RELAY_ROWS,
      sessions.map((session) => ({ parent: session, row: session })),
    );
    return findSessions(new Set<string>(), relayHost(locations), {}, failures);
  };

  const find = (locations: ReadonlyMap<string, ControlledLocation>, ...sessions: string[]) =>
    findWithFailures(locations, new Map(), ...sessions);

  it("keeps a session live without a group when its location read fails", async () => {
    const locations = new Map<string, ControlledLocation>([[FIRST, new Error("removed")]]);
    const { live, roots } = await find(locations, FIRST);
    expect([...live]).toEqual([FIRST]);
    expect(roots.size).toBe(0);
  });

  it("returns no group for a confirmed-absent folder", async () => {
    const absent = temporaryFolder();
    const locations = new Map<string, ControlledLocation>([
      [FIRST, { machine: MACHINE, folder: absent }],
    ]);
    const { live, roots } = await find(locations, FIRST);
    expect([...live]).toEqual([FIRST]);
    expect(roots.size).toBe(0);
  });

  it("groups direct and symlinked locations by real root and separates different roots", async () => {
    const base = temporaryFolder();
    const one = makeRoot(base, "one");
    const two = makeRoot(base, "two");
    const alias = join(base, "alias");
    symlinkSync(one.root, alias, "dir");
    const locations = new Map<string, ControlledLocation>([
      [FIRST, { machine: MACHINE, folder: one.location }],
      [SECOND, { machine: MACHINE, folder: join(alias, "location") }],
      [FORK, { machine: MACHINE, folder: two.location }],
    ]);
    const { live, roots } = await find(locations, FIRST, SECOND, FORK);
    expect([...live]).toEqual([FIRST, SECOND, FORK]);
    expect([...roots]).toEqual([
      [realpathSync(one.root), [FIRST, SECOND]],
      [realpathSync(two.root), [FORK]],
    ]);
  });

  it("reports a dangling coordination-kit.json symlink once and keeps the other roots", async () => {
    const base = temporaryFolder();
    const bad = join(base, "bad");
    mkdirSync(bad);
    const config = join(bad, "coordination-kit.json");
    symlinkSync("missing-config", config);
    const good = makeRoot(base, "good");
    const locations = new Map<string, ControlledLocation>([
      [FIRST, { machine: MACHINE, folder: bad }],
      [SECOND, { machine: MACHINE, folder: good.location }],
    ]);
    const failures = new Map<string, string>();
    const errors: unknown[][] = [];
    Reflect.set(globalThis, RELAY_ERRORS, errors);

    const first = await findWithFailures(locations, failures, FIRST, SECOND);
    const second = await findWithFailures(locations, failures, FIRST, SECOND);
    for (const { live, roots } of [first, second]) {
      expect([...live]).toEqual([FIRST, SECOND]);
      expect([...roots]).toEqual([[realpathSync(good.root), [SECOND]]]);
    }
    expect(errors).toHaveLength(1);
    expect(errors[0]?.[0]).toContain(FIRST);
    expect(errors[0]?.[1]).toMatchObject({ code: "ENOENT" });

    rmSync(config);
    writeFileSync(config, "{}\n");
    const recovered = await findWithFailures(locations, failures, FIRST, SECOND);
    expect([...recovered.roots]).toEqual([
      [realpathSync(bad), [FIRST]],
      [realpathSync(good.root), [SECOND]],
    ]);
    expect(failures.size).toBe(0);
    expect(errors).toHaveLength(1);
  });

  it("does not look up the root of a location on another machine", async () => {
    const root = temporaryFolder();
    symlinkSync("missing-config", join(root, "coordination-kit.json"));
    const locations = new Map<string, ControlledLocation>([
      [FIRST, { machine: "another-machine", folder: root }],
    ]);
    const { live, roots } = await find(locations, FIRST);
    expect([...live]).toEqual([FIRST]);
    expect(roots.size).toBe(0);
  });
});
