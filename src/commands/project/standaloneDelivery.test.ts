import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { main } from "../../cli.ts";
import { appLayout, loadLayout, reviewScope, UnknownApp } from "../../core/configuration/layout.ts";
import { systemGit } from "../../core/git.ts";
import { busEventId, derivedId } from "../../store/messages/notices.ts";

const PROJECT = "example";
const MAINTAINER = "00000000-0000-4000-8000-000000000001";
const BUILDER = "00000000-0000-4000-8000-000000000002";
const MESSAGE = "00000000-0000-4000-8000-000000000003";

function checkout() {
  const root = mkdtempSync(join(tmpdir(), "ck-standalone-delivery-"));
  systemGit({})(root, ["init", "-q", "-b", "main"]);
  const cli = async (caller: string, ...args: string[]) => {
    let out = "";
    let err = "";
    const code = await main(
      {
        cwd: root,
        env: { CODEX_THREAD_ID: caller, PATH: process.env.PATH },
        err: (text) => (err += text),
        out: (text) => (out += text),
      },
      args,
    );
    expect(code, `${args.join(" ")} ${err}`).toBe(0);
    return JSON.parse(out) as unknown;
  };
  return { cli, root };
}

// Include empty directories so even creating the runner's bus is observable.
function snapshot(root: string) {
  const dir = join(root, ".coordination-kit");
  const state = readdirSync(dir, { recursive: true, withFileTypes: true }).map((entry) => {
    const path = join(entry.parentPath, entry.name);
    return [path, entry.isDirectory() ? null : readFileSync(path)];
  });
  return {
    config: readFileSync(join(root, "coordination-kit.json")),
    state: Object.fromEntries(state),
  };
}

it("keeps ordinary standalone projects without a delivery adapter app-free", async () => {
  const { cli, root } = checkout();
  try {
    await cli(MAINTAINER, "init", "--project", PROJECT);
    writeFileSync(join(root, "delivery-kit.json"), "{}");
    const before = snapshot(root);
    const layout = loadLayout(root);
    expect(layout.mode).toBe("standalone");
    expect(layout.project?.project.id).toBe(PROJECT);
    expect(layout.config.apps).toEqual({});
    expect(() => appLayout(layout, PROJECT)).toThrow(UnknownApp);
    expect(snapshot(root)).toEqual(before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("selects delivery in an existing standalone checkout without migrating or initializing state", async () => {
  const { cli, root } = checkout();
  try {
    await cli(
      MAINTAINER,
      "init",
      "--project",
      PROJECT,
      "--role",
      "maintainer",
      "--role",
      "builder",
    );
    await cli(MAINTAINER, "project", "register", "--role", "maintainer");
    await cli(BUILDER, "project", "register", "--role", "builder");
    expect(await cli(BUILDER, "session", "start")).toMatchObject({
      role: "builder",
      conversation: BUILDER,
    });
    await cli(
      MAINTAINER,
      "task",
      "propose",
      "fix",
      "--owner",
      "maintainer",
      "--title",
      "Fix input",
      "--description",
      "Reject blanks.",
    );
    await cli(BUILDER, "question", "open", "q-input", "--title", "Reject whitespace?");
    await cli(
      BUILDER,
      "hold",
      "set",
      "h-input",
      "--role",
      "builder",
      "--reason",
      "Waiting for input.",
    );
    await cli(
      MAINTAINER,
      "msg",
      "send",
      MESSAGE,
      "--to",
      "builder",
      "--body",
      "Review the input rules.",
    );
    const original = loadLayout(root);
    expect(original.config.apps).toEqual({});
    const before = snapshot(root);
    const read = async () => ({
      task: await cli(MAINTAINER, "task", "show", "fix"),
      inbox: await cli(BUILDER, "msg", "peek"),
      questions: await cli(BUILDER, "question", "list", "--state", "pending"),
      holds: await cli(BUILDER, "hold", "list", "--state", "active"),
    });
    const records = await read();
    expect(records).toMatchObject({
      task: { task: { id: "fix", proposal: { actor: { nativeId: MAINTAINER } } } },
      inbox: { role: "builder", messages: [{ id: MESSAGE }] },
      questions: { questions: [{ id: "q-input" }] },
      holds: { holds: [{ id: "h-input" }] },
    });
    const adapter = join(root, "delivery-adapter.json");
    writeFileSync(
      adapter,
      JSON.stringify({
        path: "node_modules/@andornaut/delivery-kit/adapters/coordination-kit.mjs",
        schema: 1,
      }),
    );
    const first = loadLayout(root);
    expect(await read()).toEqual(records);
    expect(snapshot(root)).toEqual(before);
    const second = loadLayout(root);
    expect(await read()).toEqual(records);
    expect(snapshot(root)).toEqual(before);
    for (const layout of [first, second]) {
      expect(layout.mode).toBe("standalone");
      expect(layout.project).toEqual(original.project);
      expect(layout.config.timezone).toBe("UTC");
      expect(layout.config.wakeMinutes).toEqual([]);
      expect(Object.keys(layout.config.apps)).toEqual([PROJECT]);
      expect(layout.config.apps[PROJECT]).toMatchObject({
        path: ".",
        roles: original.project!.project.roles,
      });
      expect(reviewScope(layout, PROJECT)).toEqual(reviewScope(original, PROJECT));
      expect(appLayout(layout, PROJECT)).toMatchObject({
        repo: root,
        appId: PROJECT,
        busDir: join(root, ".coordination-kit", "apps", PROJECT, "bus"),
      });
    }
    expect(await cli(MAINTAINER, "events", "ingest", "--app", PROJECT)).toMatchObject({
      appId: PROJECT,
      reason: "no-events",
    });
    expect(snapshot(root)).toEqual(before);
    rmSync(adapter);
    expect(() => appLayout(loadLayout(root), PROJECT)).toThrow(UnknownApp);
    expect(await read()).toEqual(records);
    expect(snapshot(root)).toEqual(before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("routes runner events from a configured events source without delivery-kit.json roles", async () => {
  const { cli, root } = checkout();
  try {
    await cli(
      MAINTAINER,
      "init",
      "--project",
      PROJECT,
      "--role",
      "maintainer",
      "--role",
      "builder",
    );
    await cli(MAINTAINER, "project", "register", "--role", "maintainer");
    await cli(BUILDER, "project", "register", "--role", "builder");
    await cli(BUILDER, "session", "start");
    const configFile = join(root, "coordination-kit.json");
    const config = JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>;
    const events = { path: "runner/bus", recipient: "builder", workerParents: ["maintainer"] };
    writeFileSync(configFile, JSON.stringify({ ...config, events }));
    // Delivery Kit 14 keeps only scheduledTicks in reports.
    writeFileSync(
      join(root, "delivery-kit.json"),
      JSON.stringify({ reports: { scheduledTicks: true }, schema: 1 }),
    );
    const layout = loadLayout(root);
    expect(appLayout(layout, PROJECT)).toMatchObject({
      busDir: join(root, "runner/bus"),
      events,
    });
    const id = busEventId(PROJECT, "blocked-gate", "a1");
    const event = {
      schema: 1,
      id,
      appId: PROJECT,
      kind: "gate",
      type: "blocked-gate",
      key: "a1",
      at: "2026-11-18T15:00:00Z",
      sha: null,
      status: "blocked",
      detail: "lint failed",
      work: null,
    };
    mkdirSync(join(root, "runner/bus"), { recursive: true });
    writeFileSync(join(root, "runner/bus/events.jsonl"), `${JSON.stringify(event)}\n`);
    expect(await cli(MAINTAINER, "events", "ingest", "--app", PROJECT)).toMatchObject({
      appId: PROJECT,
      delivered: 1,
      status: "delivered",
    });
    expect(await cli(BUILDER, "msg", "peek")).toMatchObject({
      role: "builder",
      messages: [{ id: derivedId("bus-event", id) }],
    });
    // The project root keeps its app's bus channel in status.
    let status = "";
    await main(
      {
        cwd: root,
        env: { CODEX_THREAD_ID: MAINTAINER, PATH: process.env.PATH },
        err: () => undefined,
        out: (text) => (status += text),
      },
      ["status"],
    );
    expect(JSON.parse(status)).toMatchObject({
      repositories: [{ deployment: { channel: "bus" }, kind: "coordinator" }],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
