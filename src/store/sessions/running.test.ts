import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { expect, it } from "vitest";

import {
  ARCHIVE_RECORD,
  claudeFixture,
  runningClient,
  writeRecords,
  writeTranscript,
} from "../../adapters/claude/testFixture.ts";
import type { RpcClient } from "../../adapters/codex/rpc.ts";
import { recordAct } from "../../adapters/shared/kitAct.ts";
import { connectionPath } from "../../adapters/shared/wakeFile.ts";
import type { Layout } from "../../core/configuration/layout.ts";
import { CLAUDE_COORDINATOR } from "../../core/testFixtures.ts";
import { readRegistry } from "../../registry/store.ts";
import { codexClient, sessionStates } from "./running.ts";

const HOME = mkdtempSync(join(tmpdir(), "coordination-kit-"));

it.each([
  [
    "a configured path that is no absolute path",
    { CODEX_CONTROL_SOCKET: "/explicit\0socket", HOME },
  ],
  [
    "a configured socket that is missing",
    { CODEX_CONTROL_SOCKET: join(HOME, "missing.sock"), HOME },
  ],
  ["a managed socket that is missing", { HOME }],
])("reads %s as no Codex connection", async (_name, env) => {
  expect(await codexClient({ env, layout: {} as Layout })).toBeNull();
});

it.each([
  ["assumed to run with a transcript", "transcript", "assumed"],
  ["stopped without a transcript in a readable folder", "empty", false],
  ["stopped without a transcripts folder", "absent", false],
  ["assumed to run when the transcripts cannot be read", "unreadable", "assumed"],
])("counts a Claude session without a connection as %s", async (_name, projects, state) => {
  const { base, layout } = claudeFixture();
  const config = join(base, projects);
  mkdirSync(config);
  if (projects === "transcript") {
    writeTranscript(join(config, "projects", "project"), CLAUDE_COORDINATOR);
  } else if (projects === "empty") {
    mkdirSync(join(config, "projects", "project"), { recursive: true });
  } else if (projects === "unreadable") {
    // A file where the folder belongs cannot be listed, whoever runs the test.
    writeFileSync(join(config, "projects"), "");
  }
  const sessions = readRegistry(layout).sessions.filter(
    ({ conversation }) => conversation === CLAUDE_COORDINATOR,
  );
  expect(sessions).toHaveLength(1);
  const states = await sessionStates({ env: { CLAUDE_CONFIG_DIR: config }, layout }, sessions);
  expect([...states.values()]).toEqual([state]);
});

it.each(["claude", "pi", "pi-roam"] as const)(
  "reports a malformed connection file as unknown for %s",
  async (harness) => {
    const { layout } = claudeFixture();
    const session = readRegistry(layout).sessions.find(({ name }) => name === "game-coordinator")!;
    const path = connectionPath(layout, session.name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{");
    const states = await sessionStates({ env: {}, layout }, [{ ...session, harness }]);
    expect(states.get(session.name)).toBeNull();
  },
);

it("counts a Claude session that the user archived as stopped while its client runs", async () => {
  const { base, layout } = claudeFixture();
  const session = readRegistry(layout).sessions.find(({ name }) => name === "game-coordinator")!;
  await runningClient(layout, session.name);
  const config = join(base, "claude");
  const state = async () =>
    (await sessionStates({ env: { CLAUDE_CONFIG_DIR: config }, layout }, [session])).get(
      session.name,
    );
  expect(await state()).toBe(true);
  writeRecords(join(config, "projects", "project"), session.conversation, [ARCHIVE_RECORD]);
  expect(await state()).toBe(false);
});

it("counts a Pi session without a connection as stopped", async () => {
  const { layout } = claudeFixture();
  const session = readRegistry(layout).sessions.find(({ name }) => name === "game-coordinator")!;
  const states = await sessionStates({ env: {}, layout }, [{ ...session, harness: "pi" }]);
  expect(states.get(session.name)).toBe(false);
});

it("counts a Codex session with a loaded thread as stopped from `session stop` to its next start", async () => {
  const { base, layout } = claudeFixture();
  const found = readRegistry(layout).sessions.find(({ name }) => name === "game-coordinator")!;
  const session = { ...found, harness: "codex" as const };
  const client = {
    call: () => Promise.resolve({ data: [session.conversation], nextCursor: null }),
  } as unknown as RpcClient;
  const state = async () =>
    (
      await sessionStates({ env: { CODEX_HOME: join(base, "codex") }, layout }, [session], client)
    ).get(session.name);
  // As one that the user runs in a terminal, of which the kit has no record.
  expect(await state()).toBe(true);
  recordAct(join(layout.varDir, "launch"), session, "stopped");
  expect(await state()).toBe(false);
  recordAct(join(layout.varDir, "launch"), session, "started");
  expect(await state()).toBe(true);
  // The user archives it.
  const archive = join(base, "codex", "archived_sessions");
  mkdirSync(archive, { recursive: true });
  const rollout = `rollout-2026-12-25T10-00-00-${session.conversation}.jsonl`;
  writeFileSync(join(archive, rollout), "");
  expect(await state()).toBe(false);
});

it("counts a Pi Roam session as stopped while its server still holds the connection", async () => {
  const { layout } = claudeFixture();
  const found = readRegistry(layout).sessions.find(({ name }) => name === "game-coordinator")!;
  const session = { ...found, harness: "pi-roam" as const };
  await runningClient(layout, session.name);
  const state = async () => (await sessionStates({ env: {}, layout }, [session])).get(session.name);
  expect(await state()).toBe(true);
  recordAct(join(layout.varDir, "launch"), session, "stopped");
  expect(await state()).toBe(false);
});
