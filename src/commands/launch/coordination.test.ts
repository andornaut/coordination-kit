import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

import { expect, it } from "vitest";

import { OPERATOR } from "../../core/address.ts";
import type { Io } from "../../core/cli/io.ts";
import { workspaceWakePaused } from "../../core/configuration/workspaceWake.ts";
import { messageStatus } from "../../store/messages/messages.ts";
import {
  ART,
  COORDINATOR,
  GAME,
  storeFixture,
  TECH,
  TECH_CODEX,
  withStore,
} from "../../store/testStore.ts";
import { coordinationOf } from "./coordination.ts";

const FRESH = "00000000-0000-4000-8000-0000000000ea";
/** What a command inherits from the sessions of each harness that run it. */
const CALLER = {
  CLAUDE_CODE_SESSION_ID: TECH,
  CODEX_THREAD_ID: ART,
  COORDINATION_KIT_VIBE_CREW: "game-coordinator",
  VIBE_SESSION: "1",
};

function setup(env: NodeJS.ProcessEnv = CALLER) {
  const { base, layout, root } = storeFixture();
  for (const { path } of Object.values(layout.config.apps)) {
    mkdirSync(resolve(root, path), { recursive: true });
  }
  const io: Io = {
    cwd: base,
    env: { HOME: base, PATH: process.env.PATH, ...env },
    err: () => undefined,
    out: () => undefined,
  };
  return { coordination: coordinationOf(io, root), io, layout, root };
}

it("sends as the operator from inside a session, with the ID that the key has always had", async () => {
  const { coordination, layout } = setup();
  const message = {
    body: "Now:",
    key: "5e0c2b44-0000-5000-8000-000000000000",
    session: "game-coordinator",
  };
  const sent = await coordination.sendMessage(message);
  // Another ID would send every running session its startup instructions again.
  expect(sent).toMatchObject({ id: "3f78f250-8bde-598f-8bc0-b759c20a2e88", state: "sent" });
  expect(await coordination.sendMessage(message)).toMatchObject({ id: sent.id });
  expect(withStore(layout, (store) => messageStatus(store, sent.id))).toMatchObject({
    from: OPERATOR,
  });
});

it("sends the same message without a session around it", async () => {
  const message = { body: "Now:", key: "a-key", session: "game-coordinator" };
  const inside = await setup().coordination.sendMessage(message);
  expect(await setup({}).coordination.sendMessage(message)).toMatchObject({ id: inside.id });
});

it("lists the crews by address and the sessions by name, read anew on each call", async () => {
  const { coordination, root } = setup();
  const before = coordination.crewList();
  expect(before.root).toBe(root);
  expect(before.crews[`${GAME}/tech`]).toMatchObject({ app: GAME, sessions: ["archie-tech"] });
  expect(before.sessions["archie-tech"]).toMatchObject({
    conversation: TECH,
    crew: `${GAME}/tech`,
    harness: "claude",
    lead: true,
  });
  const joined = await coordination.joinCrew({
    conversation: TECH_CODEX,
    crew: `${GAME}/tech`,
    harness: "codex",
  });
  expect(joined).toEqual({ items: [], lost: [], name: "archie-tech-codex" });
  const after = coordination.crewList();
  expect(after.revision).toBe(before.revision + 1);
  expect(after.crews[`${GAME}/tech`]!.sessions).toEqual(["archie-tech", "archie-tech-codex"]);

  expect(await coordination.transferLead([`${GAME}/tech`], "codex")).toEqual([
    {
      crew: `${GAME}/tech`,
      harness: "codex",
      lead: "archie-tech-codex",
      previous: "archie-tech",
    },
  ]);
  // The store asks the Codex app server, which does not run here, about the new conversation.
  await expect(
    coordination.rebindSession({ from: TECH_CODEX, name: "archie-tech-codex", to: FRESH }),
  ).rejects.toMatchObject({ code: "rebind-native-unavailable" });
});

it("pauses and resumes the wakes, and reports what waits", async () => {
  const { coordination, layout } = setup();
  expect(coordination.store()).toMatchObject({ pendingQuestions: [], unread: [] });
  await coordination.setWakesPaused(true);
  expect([coordination.wakesPaused(), workspaceWakePaused(layout)]).toEqual([true, true]);
  await coordination.sendMessage({ body: "Hello", key: "k", session: "game-coordinator" });
  expect(coordination.store()).toMatchObject({
    status: "available",
    unread: [{ to: "game-coordinator" }],
  });
  await coordination.setWakesPaused(false);
  expect(coordination.wakesPaused()).toBe(false);
});

it("checks the crews that it is given and lists the open work", async () => {
  const { coordination } = setup();
  const { sessions } = await coordination.crewCheck(["game-coordinator"]);
  expect(sessions).toMatchObject([{ conversation: COORDINATOR, items: [], lost: [] }]);
  const { apps, items } = coordination.workList();
  expect(apps.map(({ app }) => app)).toContain(GAME);
  expect(items).toEqual([]);
});
