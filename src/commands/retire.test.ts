import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import * as channelStatus from "../adapters/claude/channelStatus.ts";
import { channelServerLive, writeChannelStatus } from "../adapters/claude/channelStatus.ts";
import { wakeFilePath, writeWakeFile } from "../adapters/claude/wakeFile.ts";
import type { RpcClient } from "../adapters/codex/rpc.ts";
import { main } from "../cli.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";
import { type Layout, loadLayout } from "../core/configuration/layout.ts";
import * as durable from "../core/files/durable.ts";
import { TEST_CLOCK, TEST_CONTEXT, TEST_NOW } from "../core/testFixtures.ts";
import * as registryStore from "../registry/store.ts";
import { readRegistry, updateRegistry } from "../registry/store.ts";
import { Store } from "../store/db.ts";
import * as retirements from "../store/retirements.ts";
import { RETIRE_KIND } from "../store/retirements.ts";
import { ART, COORDINATOR, GAME, GAMEPLAY, storeFixture, TECH } from "../store/testStore.ts";
import { DetailedStoreError } from "../store/types.ts";
import { commit, GAME as SAMPLE, git, IDS, KIT, liveFixture, ROLES } from "../work/testLive.ts";
import { retireApp } from "./retire.ts";

type Run = (...argv: string[]) => Promise<{
  code: number;
  err: string;
  json: Record<string, unknown> | null;
  out: string;
}>;

function cli(root: string, session?: string): Run {
  const env = {
    PATH: process.env.PATH,
    ...(session === undefined ? {} : { CLAUDE_CODE_SESSION_ID: session }),
  };
  return async (...argv) => {
    let out = "";
    let err = "";
    const code = await main(
      { cwd: root, env, err: (text) => (err += text), out: (text) => (out += text) },
      ["--root", root, ...argv],
    );
    let json: Record<string, unknown> | null = null;
    try {
      json = JSON.parse(out) as Record<string, unknown>;
    } catch {
      // Not JSON.
    }
    return { code, err, json, out };
  };
}

function withStore<T>(root: string, body: (store: Store) => T): T {
  const store = Store.forLayout(TEST_CONTEXT, loadLayout(root));
  try {
    return body(store);
  } finally {
    store.close();
  }
}

function append(root: string, events: readonly { kind: string; key: string; payload: object }[]) {
  withStore(root, (store) => {
    for (const event of events) {
      store.append({
        ...event,
        actor: { nativeId: null, role: "game-coordinator" },
        payload: { ...event.payload },
      });
    }
  });
}

function work(repository: string, id: string, owner: string, finished: boolean) {
  const payload = { id, owner, repository };
  return [
    {
      key: `work.started:${repository}:${id}`,
      kind: "work.started",
      payload: { ...payload, parent: null },
    },
    ...(finished
      ? [{ key: `work.finished:${repository}:${id}`, kind: "work.finished", payload }]
      : []),
  ];
}

const retiredEvents = (root: string) =>
  withStore(root, (store) => store.events({ kinds: [RETIRE_KIND] }));

/** A sleeping Node process run as `node SCRIPT wake serve`, killed when the test ends. */
function server(directory: string) {
  const script = join(directory, "server.mjs");
  writeFileSync(script, "setInterval(() => {}, 1000);\n");
  const child = spawn(process.execPath, [script, "wake", "serve"], { stdio: "ignore" });
  onTestFinished(() => {
    child.kill("SIGKILL");
  });
  return { argv: [process.execPath, script, "wake", "serve"], child, script };
}

function serve(layout: Layout, role: string, pid: number, argv: string[]) {
  writeChannelStatus(layout, {
    argv,
    conversation: GAMEPLAY,
    distSha256: "0".repeat(64),
    pid,
    role,
    schema: 2,
    startedAt: TEST_NOW,
    version: "0.0.0",
  });
}

async function started(child: ReturnType<typeof spawn>) {
  await new Promise<void>((resolve) => {
    child.once("spawn", () => resolve());
  });
}

describe("role retire", () => {
  it("removes the app, keeps its history readable and hides its work records", async () => {
    const fixture = liveFixture();
    const { root } = fixture;
    const layout = loadLayout(root);
    const coordinator = cli(root, IDS.coordinator);
    const operator = cli(root);
    updateRegistry(TEST_CLOCK, layout, 1, (registry) => {
      registry.operations[SAMPLE] = { busOwner: ROLES.tech };
      // Transfers are records no command finishes: an unconfirmed one does not block.
      registry.transfers.push(
        {
          from: "claude",
          marker: "transfer-1",
          phase: "accepted",
          roles: [ROLES.tech, ROLES.coordinator],
          to: "codex",
        },
        {
          from: "claude",
          marker: "transfer-2",
          phase: "accepted",
          roles: [ROLES.tech],
          to: "codex",
        },
      );
    });
    append(root, [
      ...work(SAMPLE, "sg-0001", ROLES.tech, true),
      ...work("old-kit", "ok-0001", "old-kit", true),
      {
        key: "wake.guarded:w-1",
        kind: "wake.guarded",
        payload: {
          count: 1,
          harness: "claude",
          reason: "channel-server-stale",
          role: ROLES.tech,
          wake: "w-1",
        },
      },
    ]);
    const staleRoles = async () =>
      ((await operator("status")).json!.staleChannels as { role: string }[]).map(
        ({ role }) => role,
      );
    expect(await staleRoles()).toEqual([ROLES.tech]);
    const sent = await cli(root, IDS.tech)(
      "msg",
      "send",
      "--to",
      ROLES.coordinator,
      "--body",
      "Done.",
    );
    expect(sent.code, sent.err).toBe(EXIT_OK);
    serve(layout, ROLES.tech, 1, ["/nonexistent/node", "/nonexistent/cli.js", "wake", "serve"]);
    writeWakeFile(layout, { count: 1, role: ROLES.tech });
    const closedIds = async () =>
      ((await operator("work", "list", "--state", "closed")).json!.items as { id: string }[]).map(
        ({ id }) => id,
      );
    expect(await closedIds()).toEqual(expect.arrayContaining(["sg-0001", "ok-0001"]));

    const entry = JSON.parse(readFileSync(layout.configFile, "utf8")).apps[SAMPLE];
    const retired = await coordinator("role", "retire", SAMPLE);
    expect(retired.code, retired.err).toBe(EXIT_OK);
    const event = retiredEvents(root);
    expect(event).toHaveLength(1);
    expect(event[0]).toMatchObject({
      actor: { role: ROLES.coordinator },
      payload: { app: SAMPLE, roles: [ROLES.art, ROLES.tech] },
    });
    const wake = wakeFilePath(layout, ROLES.tech);
    expect(retired.json).toEqual({
      app: SAMPLE,
      config: join(root, "coordination-kit.json"),
      event: { key: event[0]!.key, seq: event[0]!.seq },
      registry: { revision: 3 },
      removed: [
        channelStatus.channelStatusPath(layout, ROLES.tech),
        wake,
        wake.replace(/\.json$/u, ".lock"),
      ],
      resumed: false,
      roles: [ROLES.art, ROLES.tech],
      schema: 1,
    });
    expect(event[0]!.key).toMatch(new RegExp(`^app\\.retired:${SAMPLE}:[0-9a-f-]{36}$`, "u"));
    const configured = JSON.parse(readFileSync(layout.configFile, "utf8"));
    expect(Object.keys(configured.apps)).toEqual([KIT, "game-coordinator"]);
    const registry = readRegistry(loadLayout(root));
    expect(Object.keys(registry.roles).sort()).toEqual([ROLES.coordinator, KIT]);
    expect(registry.operations).toEqual({});
    expect(registry.transfers).toMatchObject([
      { marker: "transfer-1", roles: [ROLES.coordinator] },
    ]);
    expect(existsSync(join(layout.varDir, "wake", "roles", SAMPLE))).toBe(false);
    expect(existsSync(join(layout.varDir, "retire", `${SAMPLE}.json`))).toBe(false);

    // History reads; the retired app's records leave work list, an unconfigured app's stay.
    const history = await operator("msg", "history");
    expect(history.code, history.err).toBe(EXIT_OK);
    expect(history.out).toContain(ROLES.tech);
    expect(await closedIds()).toEqual(expect.arrayContaining(["ok-0001"]));
    expect(await closedIds()).not.toContain("sg-0001");
    expect(await staleRoles()).toEqual([]);
    for (const argv of [
      ["role", "list"],
      ["status"],
      ["work", "list"],
      ["msg", "inbox"],
      ["question", "list"],
      ["hold", "list"],
      ["store", "rebuild"],
      ["store", "prune"],
    ]) {
      // Each command reads what the one before wrote.
      // eslint-disable-next-line no-await-in-loop
      const result = await coordinator(...argv);
      expect([argv, result.code, result.err]).toEqual([argv, EXIT_OK, ""]);
    }
    expect(await closedIds()).not.toContain("sg-0001");
    expect(retiredEvents(root)).toHaveLength(1);
    expect(await operator("msg", "send", "--to", SAMPLE, "--body", "Hello.")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"recipient-unregistered"}\n',
    });
    expect(await operator("role", "rename", KIT, SAMPLE)).toMatchObject({
      code: EXIT_REFUSED,
      err: `{"error":"rename-target-exists","reason":"${SAMPLE}"}\n`,
    });
    expect(await operator("role", "retire", SAMPLE)).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"retire-unknown"}\n',
    });

    // The app registers in a second root, then is configured again in the first.
    const second = join(fixture.base, "second");
    mkdirSync(second);
    git(second, "init", "-q", "-b", "main");
    writeFileSync(join(second, ".gitignore"), "/.coordination-kit/\n");
    writeFileSync(
      join(second, "coordination-kit.json"),
      `${JSON.stringify({ apps: { [SAMPLE]: entry, second: { path: "." } }, schema: 2 })}\n`,
    );
    const elsewhere = await cli(second, IDS.tech)("role", "join", ROLES.tech);
    expect(elsewhere.code, elsewhere.err).toBe(EXIT_OK);
    writeFileSync(
      layout.configFile,
      `${JSON.stringify({ ...configured, apps: { ...configured.apps, [SAMPLE]: entry } }, null, 2)}\n`,
    );
    expect(await closedIds()).toContain("sg-0001");
    const rejoined = await cli(root, IDS.tech)("role", "join", ROLES.tech);
    expect(rejoined.code, rejoined.err).toBe(EXIT_OK);
    const again = await coordinator("role", "retire", SAMPLE);
    expect(again.code, again.err).toBe(EXIT_OK);
    const events = retiredEvents(root);
    expect(events).toHaveLength(2);
    expect(events[1]!.key).not.toBe(events[0]!.key);
  });

  it("refuses work the journal closes while its work file is open", async () => {
    const file = (id: string, status: string, extra = "") =>
      `---\nid: ${id}\ntitle: Item\nstatus: ${status}\n${extra}---\n`;
    const { kit, root } = liveFixture({
      kit: {
        "sk-0001": file("sk-0001", "approved"),
        "sk-0002": file("sk-0002", "done"),
        "sk-0003": file("sk-0003", "approved"),
        "sk-0004": file("sk-0004", "done", "supersedes: sk-0003\n"),
        "sk-0005": file("sk-0005", "approved"),
      },
    });
    const operator = cli(root);
    append(
      root,
      // sk-0005 was never started, and sk-0006 has no work file.
      ["sk-0001", "sk-0002", "sk-0003", "sk-0006"].flatMap((id) => work(KIT, id, KIT, true)),
    );
    const refused = await operator("role", "retire", KIT);
    expect(refused.code).toBe(EXIT_REFUSED);
    const { blockers } = JSON.parse(refused.err) as { blockers: unknown };
    expect(blockers).toEqual([
      {
        id: `${KIT}:sk-0001`,
        kind: "work-file",
        settle: `commit status: done in the work file of ${KIT}:sk-0001`,
      },
    ]);
    const path = join(kit, "docs", "work", "sk-0001.md");
    writeFileSync(path, file("sk-0001", "done"));
    // The default branch decides, not the working tree.
    expect((await operator("role", "retire", KIT)).code).toBe(EXIT_REFUSED);
    commit(kit, "Close sk-0001", {});
    const retired = await operator("role", "retire", KIT);
    expect(retired.code, retired.err).toBe(EXIT_OK);
  });

  it("retires an app under the name an earlier rename gave it", async () => {
    const { root } = liveFixture();
    const operator = cli(root);
    append(root, work(KIT, "sk-0001", KIT, true));
    expect((await operator("role", "rename", KIT, "paint-kit")).code).toBe(EXIT_OK);
    const listed = await operator("work", "list", "--state", "closed");
    expect(listed.json!.items).toMatchObject([{ app: "paint-kit", id: "sk-0001" }]);
    const retired = await operator("role", "retire", "paint-kit");
    expect(retired.code, retired.err).toBe(EXIT_OK);
    expect(retiredEvents(root)[0]?.payload).toEqual({ app: "paint-kit", roles: ["paint-kit"] });
    const closed = await operator("work", "list", "--state", "closed");
    expect(closed.code, closed.err).toBe(EXIT_OK);
    expect(closed.json!.items).toEqual([]);
    expect((await operator("role", "rename", KIT, "brush-kit")).err).toBe(
      '{"error":"rename-unknown"}\n',
    );
    expect((await operator("role", "retire", KIT)).err).toBe('{"error":"retire-unknown"}\n');
  });

  it("refuses the app at the root, another app's bus owner, other sessions and APP/ROLE", async () => {
    const { layout, root } = storeFixture();
    const operator = cli(root);
    expect(await operator("role", "retire", "game-coordinator")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"retire-root-app"}\n',
    });
    expect(await operator("role", "retire", "nope")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"retire-unknown"}\n',
    });
    expect((await operator("role", "retire", `${GAME}/tech`)).code).toBe(EXIT_USAGE);
    expect(await cli(root, TECH)("role", "retire", "art-kit")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"retire-not-authorized","reason":"run as the operator or a session of game-coordinator"}\n',
    });
    updateRegistry(TEST_CLOCK, layout, 1, (registry) => {
      registry.operations["chibis-way-home"] = { busOwner: `${GAME}/tech` };
    });
    expect(await cli(root, COORDINATOR)("role", "retire", GAME)).toMatchObject({
      code: EXIT_REFUSED,
      err: `{"error":"retire-bus-owner","reason":"${GAME}/tech owns chibis-way-home"}\n`,
    });
  });
});

/** The fixture with every role on Claude, so no Codex socket is consulted. */
function claudeFixture() {
  return storeFixture((roles) => {
    roles[`${GAME}/art`] = { conversations: { claude: ART }, ownership: "active" };
  });
}

describe("role retire blockers", () => {
  const TECH_ROLE = `${GAME}/tech`;

  it.each<[string, (fixture: ReturnType<typeof claudeFixture>) => Promise<void> | void, string]>([
    [
      "hold",
      ({ root }) =>
        append(root, [
          {
            key: "hold.set:c-1",
            kind: "hold.set",
            payload: { id: "c-1", reason: "Wait", role: "game-coordinator", scope: `app:${GAME}` },
          },
        ]),
      "hold release c-1",
    ],
    [
      "hold",
      ({ root }) =>
        append(root, [
          {
            key: "hold.set:c-2",
            kind: "hold.set",
            payload: {
              id: "c-2",
              reason: "Wait",
              role: "game-coordinator",
              scope: `work:${GAME}:adw-0001`,
            },
          },
        ]),
      "hold release c-2",
    ],
    [
      "question",
      async ({ root }) => {
        expect((await cli(root, TECH)("question", "open", "q-1", "--title", "Ship?")).code).toBe(
          EXIT_OK,
        );
      },
      "question answer q-1, or question cancel q-1",
    ],
    [
      "handoff",
      async ({ root }) => {
        expect((await cli(root)("handoff", "open", "--harness", "codex", TECH_ROLE)).code).toBe(
          EXIT_OK,
        );
      },
      "handoff complete ",
    ],
    [
      "message",
      async ({ root }) => {
        const sent = await cli(root)("msg", "send", "--to", TECH_ROLE, "--body", "Go.");
        expect(sent.code, sent.err).toBe(EXIT_OK);
      },
      "msg close ",
    ],
    [
      "message",
      async ({ root }) => {
        const sent = await cli(root)("msg", "send", "--to", TECH_ROLE, "--body", "Go.");
        expect(sent.code, sent.err).toBe(EXIT_OK);
        // Collected but not closed.
        expect((await cli(root, TECH)("msg", "inbox")).code).toBe(EXIT_OK);
      },
      "msg close ",
    ],
    [
      "work",
      ({ root }) => append(root, work(GAME, "adw-0001", TECH_ROLE, false)),
      `work verify ${GAME}:adw-0001, or work cancel ${GAME}:adw-0001`,
    ],
    [
      "work",
      ({ root }) => append(root, work("art-kit", "ak-0001", TECH_ROLE, false)),
      "work verify art-kit:ak-0001, or work cancel art-kit:ak-0001",
    ],
    [
      "session",
      async ({ base, layout }) => {
        const { argv, child } = server(base);
        await started(child);
        serve(layout, `${GAME}/gameplay`, child.pid!, argv);
      },
      `end the session of ${GAME}/gameplay`,
    ],
  ])("refuses a %s and changes nothing", async (kind, block, settle) => {
    const fixture = claudeFixture();
    const { layout, root } = fixture;
    await block(fixture);
    const before = {
      config: readFileSync(layout.configFile, "utf8"),
      head: withStore(root, (store) => store.head()),
      registry: readRegistry(layout).revision,
    };
    const refused = await cli(root)("role", "retire", GAME);
    expect(refused.code).toBe(EXIT_REFUSED);
    const line = JSON.parse(refused.err) as { blockers: Record<string, string>[] };
    expect(line).toMatchObject({ app: GAME, error: "retire-blocked" });
    expect(line.blockers).toHaveLength(1);
    expect(line.blockers[0]).toMatchObject({ kind });
    expect(line.blockers[0]!.settle).toContain(settle);
    expect({
      config: readFileSync(layout.configFile, "utf8"),
      head: withStore(root, (store) => store.head()),
      registry: readRegistry(layout).revision,
    }).toEqual(before);
    expect(existsSync(join(layout.varDir, "retire"))).toBe(false);
  });

  it("names every blocker at once in its refusal line", async () => {
    const { root } = claudeFixture();
    append(root, [
      ...work(GAME, "adw-0001", TECH_ROLE, false),
      {
        key: "hold.set:t-1",
        kind: "hold.set",
        payload: { id: "t-1", reason: "Wait", role: TECH_ROLE, scope: "role" },
      },
    ]);
    const refused = await cli(root)("role", "retire", GAME);
    const item = `${GAME}:adw-0001`;
    expect(refused.err).toBe(
      `{"error":"retire-blocked","reason":"hold t-1; work ${item}","app":"${GAME}",` +
        `"blockers":[{"id":"t-1","kind":"hold","settle":"hold release t-1"},` +
        `{"id":"${item}","kind":"work","settle":"work verify ${item}, or work cancel ${item}"}]}\n`,
    );
  });

  it("refuses a loaded Codex thread, and an unanswered socket as unknown", async () => {
    const { layout } = storeFixture();
    const client = (loaded: string[]): RpcClient => ({
      call: (method) =>
        method === "thread/loaded/list"
          ? Promise.resolve({ data: loaded, nextCursor: null })
          : Promise.reject(new Error(`unexpected ${method}`)),
      close() {},
    });
    const retire = (connect: () => Promise<RpcClient>) =>
      retireApp(
        { clock: TEST_CLOCK, env: { PATH: process.env.PATH }, layout, ports: { connect } },
        GAME,
      );
    const blockers = async (connect: () => Promise<RpcClient>) => {
      try {
        await retire(connect);
      } catch (error) {
        expect(error).toBeInstanceOf(DetailedStoreError);
        return (error as DetailedStoreError).details.blockers;
      }
      throw new Error("not refused");
    };
    expect(await blockers(() => Promise.resolve(client([ART])))).toEqual([
      { id: `${GAME}/art`, kind: "session", settle: `end the session of ${GAME}/art` },
    ]);
    expect(await blockers(() => Promise.reject(new Error("ECONNREFUSED")))).toEqual([
      {
        id: `${GAME}/art`,
        kind: "session-unknown",
        settle: "start the Codex app server at CODEX_CONTROL_SOCKET and run this again",
      },
    ]);
    const done = await retire(() => Promise.resolve(client([])));
    expect(done).toMatchObject({ app: GAME, resumed: false });
  });
});

describe("channel server liveness", () => {
  it("holds while the recorded server runs and not for a reused PID or after it exits", async () => {
    const { base, layout } = storeFixture();
    const { argv, child } = server(base);
    await started(child);
    const role = `${GAME}/gameplay`;
    serve(layout, role, child.pid!, argv);
    expect(channelServerLive(layout, role)).toBe(true);
    serve(layout, role, child.pid!, [process.execPath, join(base, "other.mjs"), "wake", "serve"]);
    expect(channelServerLive(layout, role)).toBe(false);
    serve(layout, role, child.pid!, [...argv.slice(0, 3), "other"]);
    expect(channelServerLive(layout, role)).toBe(false);
    serve(layout, role, child.pid!, argv);
    const exited = new Promise((resolve) => {
      child.once("exit", resolve);
    });
    child.kill("SIGKILL");
    await exited;
    expect(channelServerLive(layout, role)).toBe(false);
  });
});

/** Make the spied function throw on its next call only. */
function once(spy: {
  mockImplementationOnce: (fn: () => never) => unknown;
  mockRestore: () => void;
}) {
  spy.mockImplementationOnce(() => {
    throw new Error("interrupted");
  });
  return spy;
}

describe("role retire interruptions", () => {
  const roles = [`${GAME}/art`, `${GAME}/gameplay`, `${GAME}/tech`];

  it.each([
    [
      "the marker",
      (layout: Layout) => {
        const write = durable.writeDurable;
        return vi.spyOn(durable, "writeDurable").mockImplementation((path, ...rest) => {
          if (path === layout.configFile) {
            throw new Error("interrupted");
          }
          return write(path, ...rest);
        });
      },
      false,
    ],
    ["the configuration", () => once(vi.spyOn(registryStore, "retireRegistry")), true],
    ["the registry", () => once(vi.spyOn(retirements, "retireEventKey")), true],
    ["the journal", () => once(vi.spyOn(channelStatus, "channelStatusPath")), true],
  ])("finishes a retirement interrupted after %s", async (_after, interrupt, resumed) => {
    const { layout, root } = claudeFixture();
    const operator = cli(root);
    const spy = interrupt(layout);
    try {
      expect((await operator("role", "retire", GAME)).code).toBe(EXIT_INVALID);
    } finally {
      spy.mockRestore();
    }
    const finished = await operator("role", "retire", GAME);
    expect(finished.code, finished.err).toBe(EXIT_OK);
    expect(finished.json).toMatchObject({ app: GAME, resumed, roles });
    expect(Object.keys(loadLayout(root).config.apps)).not.toContain(GAME);
    expect(Object.keys(readRegistry(loadLayout(root)).roles)).toEqual(["game-coordinator"]);
    expect(retiredEvents(root)).toHaveLength(1);
    expect(existsSync(join(layout.varDir, "retire", `${GAME}.json`))).toBe(false);
    expect((await operator("role", "retire", GAME)).err).toBe('{"error":"retire-unknown"}\n');
  });

  it("refuses before any write when the registry would stay invalid", async () => {
    const { layout, root } = claudeFixture();
    const raw = JSON.parse(readFileSync(layout.configFile, "utf8"));
    delete raw.apps[GAME];
    writeFileSync(layout.configFile, `${JSON.stringify(raw, null, 2)}\n`);
    const before = readFileSync(layout.configFile, "utf8");
    expect(await cli(root)("role", "retire", "art-kit")).toMatchObject({
      code: EXIT_REFUSED,
      err: `{"error":"registry-role-unconfigured","reason":"${GAME}/art"}\n`,
    });
    expect(readFileSync(layout.configFile, "utf8")).toBe(before);
    expect(existsSync(join(layout.varDir, "retire"))).toBe(false);
    expect(retiredEvents(root)).toEqual([]);
  });

  it("retires an app removed from the configuration by hand, with its checks", async () => {
    const { layout, root } = claudeFixture();
    const raw = JSON.parse(readFileSync(layout.configFile, "utf8"));
    delete raw.apps[GAME];
    writeFileSync(layout.configFile, `${JSON.stringify(raw, null, 2)}\n`);
    append(root, work(GAME, "adw-0001", `${GAME}/tech`, false));
    const refused = await cli(root)("role", "retire", GAME);
    expect(JSON.parse(refused.err)).toMatchObject({ error: "retire-blocked" });
    append(root, [
      {
        key: `work.finished:${GAME}:adw-0001`,
        kind: "work.finished",
        payload: { id: "adw-0001", owner: `${GAME}/tech`, repository: GAME },
      },
    ]);
    const retired = await cli(root)("role", "retire", GAME);
    expect(retired.code, retired.err).toBe(EXIT_OK);
    expect(retired.json).toMatchObject({ registry: { revision: 2 }, resumed: false, roles });
    expect(readRegistry(loadLayout(root)).roles).not.toHaveProperty(`${GAME}/tech`);
  });
});
