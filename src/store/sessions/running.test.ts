import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { expect, it } from "vitest";

import {
  ARCHIVE_RECORD,
  claudeFixture,
  runningServer,
  writeRecords,
  writeTranscript,
} from "../../adapters/claude/testFixture.ts";
import { wakeServerPath } from "../../adapters/shared/wakeFile.ts";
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
])("counts a Claude session without a wake server as %s", async (_name, projects, state) => {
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
  "reports a malformed wake server status as unknown for %s",
  async (harness) => {
    const { layout } = claudeFixture();
    const session = readRegistry(layout).sessions.find(({ name }) => name === "game-coordinator")!;
    const path = wakeServerPath(layout, session.name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{");
    const states = await sessionStates({ env: {}, layout }, [{ ...session, harness }]);
    expect(states.get(session.name)).toBeNull();
  },
);

it("reports a dangling wake status symlink as unknown instead of using the transcript", async () => {
  const { base, layout } = claudeFixture();
  const session = readRegistry(layout).sessions.find(({ name }) => name === "game-coordinator")!;
  const config = join(base, "claude");
  writeTranscript(join(config, "projects", "project"), session.conversation);
  const path = wakeServerPath(layout, session.name);
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync("missing-status-target", path);
  const states = await sessionStates({ env: { CLAUDE_CONFIG_DIR: config }, layout }, [session]);
  expect(states.get(session.name)).toBeNull();
});

it("counts a Claude session that the user archived as stopped while its server runs", async () => {
  const { base, layout } = claudeFixture();
  const session = readRegistry(layout).sessions.find(({ name }) => name === "game-coordinator")!;
  await runningServer(layout, session.name);
  const config = join(base, "claude");
  const state = async () =>
    (await sessionStates({ env: { CLAUDE_CONFIG_DIR: config }, layout }, [session])).get(
      session.name,
    );
  expect(await state()).toBe(true);
  writeRecords(join(config, "projects", "project"), session.conversation, [ARCHIVE_RECORD]);
  expect(await state()).toBe(false);
});

it("counts a Pi session without a wake server as stopped", async () => {
  const { layout } = claudeFixture();
  const session = readRegistry(layout).sessions.find(({ name }) => name === "game-coordinator")!;
  const states = await sessionStates({ env: {}, layout }, [{ ...session, harness: "pi" }]);
  expect(states.get(session.name)).toBe(false);
});
