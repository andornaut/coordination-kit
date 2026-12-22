import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { runningServer } from "../../adapters/claude/testFixture.ts";
import { wakeFilePath } from "../../adapters/shared/wakeFile.ts";
import { type Layout, loadLayout } from "../../core/configuration/layout.ts";
import { setWorkspaceWakePaused } from "../../core/configuration/workspaceWake.ts";
import { coordinatorConfig, TEST_CONTEXT, writeFixtureJson } from "../../core/testFixtures.ts";
import { Store } from "../db.ts";
import { openQuestion, releaseHold, setHold } from "../decisions/questions.ts";
import { COORDINATOR, GAME, storeFixture, TECH } from "../testStore.ts";
import { messageRows, messageStatus, sendMessage } from "./messages.ts";
import { wakeFailureReportId, workspaceCoordinator } from "./recovery.ts";
import { takeAll } from "./testInbox.ts";
import { outstandingWake, wakeRecipient } from "./wake.ts";

const SENDER = { conversation: COORDINATOR, crew: "game-coordinator" };
const TECH_ACTOR = { conversation: TECH, crew: "archies-dog-walks/tech" };
const TECH_CREW = TECH_ACTOR.crew;
const TECH_SESSION = "archie-tech";

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

/** Write the fixture configuration with `change` applied to its apps, and reload the layout. */
function configure(
  root: string,
  change: (apps: Record<string, Record<string, unknown>>) => void = () => undefined,
): Layout {
  const config = coordinatorConfig() as { apps: Record<string, Record<string, unknown>> };
  change(config.apps);
  writeFixtureJson(join(root, "coordination-kit.json"), config);
  return loadLayout(root);
}

/** Move the root app away from `.`, so the workspace has no report recipient. */
function withoutRootApp(apps: Record<string, Record<string, unknown>>): void {
  apps["game-coordinator"] = { ...apps["game-coordinator"], path: "../game-coordinator" };
}

/** Make the session's Claude wake file unwritable, so each Claude wake fails. */
function breakWakeFile(layout: Layout, session: string): void {
  mkdirSync(wakeFilePath(layout, session), { recursive: true });
}

/** The store fixture with running wake servers for the tech crew and the coordinator. */
async function setup(options: { rootApp?: boolean } = {}) {
  const fixture = storeFixture();
  await runningServer(fixture.layout, TECH_SESSION);
  await runningServer(fixture.layout, "game-coordinator");
  let layout = options.rootApp === false ? configure(fixture.root, withoutRootApp) : fixture.layout;
  const store = Store.forLayout(TEST_CONTEXT, layout);
  let n = 0;
  const send = async (to: string) => {
    n++;
    sendMessage(store, SENDER, { body: `Hello ${n}.`, id: uuid(n), to });
    return wakeRecipient({ env: {}, layout, store }, to);
  };
  const reports = () =>
    messageRows(store, "game-coordinator").filter(
      (row) => row.from_crew === "coordination-kit/watchdog",
    );
  const restoreRootApp = () => (layout = configure(fixture.root));
  return { ...fixture, layout, reports, restoreRootApp, send, store };
}

describe("wake recovery", () => {
  it("clears a failed Claude wake so the next stored message retries one wake", async () => {
    const { layout, send, store } = await setup();
    breakWakeFile(layout, TECH_SESSION);
    expect(await send(TECH_CREW)).toMatchObject({ status: "failed" });
    expect(
      outstandingWake(store, TECH_CREW, { conversation: TECH, session: TECH_SESSION }),
    ).toBeNull();
    expect(await send(TECH_CREW)).toMatchObject({ status: "failed" });
    store.rebuild();
    expect(
      outstandingWake(store, TECH_CREW, { conversation: TECH, session: TECH_SESSION }),
    ).toBeNull();
  });

  it("reports a crew once after three failed or unexpectedly refused wakes, and a pull resets the streak", async () => {
    const { layout, reports, send, store } = await setup();
    breakWakeFile(layout, TECH_SESSION);
    // A message for information only is no unread message of the report.
    sendMessage(store, SENDER, { body: "FYI.", fyi: true, id: uuid(99), to: TECH_CREW });
    const failed = [await send(TECH_CREW), await send(TECH_CREW)];
    expect(reports()).toEqual([]);
    // A wake refused for a reason outside the recipient's own state counts toward the same streak:
    // here a wake server left running older code than the package installed beside it.
    const installed = join(layout.root, "installed");
    await runningServer(layout, TECH_SESSION, {
      entry: join(installed, "dist", "cli.js"),
      version: "20.3.3",
    });
    writeFileSync(join(installed, "package.json"), JSON.stringify({ version: "20.3.4" }));
    const refused = await send(TECH_CREW);
    expect(refused).toMatchObject({ status: "refused" });
    expect(store.index.get("wakes", [refused.wake!])).toMatchObject({
      detail: "wake-server-stale",
      outcome: "refused",
    });
    const wakes = [...failed, refused].map(({ wake }) => wake!);
    const first = wakeFailureReportId(TECH_CREW, 0);
    expect(reports().map(({ id }) => id)).toEqual([first]);
    const report = messageRows(store, "game-coordinator").find(({ id }) => id === first)!;
    expect(report.body).toContain(`Wakes for ${TECH_CREW} keep failing: 3 refused or failed`);
    // The reserved watchdog sender: verified, never a registry crew.
    expect(store.eventAt(Number(report.sent_seq))?.actor).toEqual({
      conversation: null,
      crew: "coordination-kit/watchdog",
    });
    expect(messageStatus(store, first)).toMatchObject({
      from: "coordination-kit/watchdog",
      senderVerification: "verified",
    });
    expect(report.body).toContain(`Wakes: ${wakes.join(", ")}.`);
    expect(report.body).toContain(`Unread messages: ${uuid(1)}, ${uuid(2)}, ${uuid(3)}.`);
    expect(JSON.parse(report.links as string)).toEqual(
      expect.arrayContaining([
        { kind: "event-kind", ref: "wake-failure-report" },
        { kind: "crew", ref: TECH_CREW },
        { kind: "wake", ref: wakes[0] },
        { kind: "message", ref: uuid(3) },
      ]),
    );
    // The coordinator gets one wake for the report.
    expect(
      store.index.rows("wakes").filter(({ crew }) => crew === "game-coordinator"),
    ).toMatchObject([{ outcome: "accepted" }]);

    await send(TECH_CREW);
    expect(reports()).toHaveLength(1);

    takeAll(store, TECH_ACTOR);
    const epoch = store.events({ kinds: ["msg.taken"] }).at(-1)!.seq;
    await send(TECH_CREW);
    await send(TECH_CREW);
    expect(reports()).toHaveLength(1);
    await send(TECH_CREW);
    expect(reports().map(({ id }) => id)).toEqual([first, wakeFailureReportId(TECH_CREW, epoch)]);

    const projected = store.index.get("wake_failures", [TECH_CREW]);
    store.index.remove("wake_failures", [TECH_CREW]);
    store.rebuild();
    expect(store.index.get("wake_failures", [TECH_CREW])).toEqual(projected);
  });

  it("never counts wakes refused by the recipient's own question, a covering hold or a wake pause", async () => {
    const { layout, reports, send, store } = await setup();
    const refused = async (reason: string) =>
      expect(await send(TECH_CREW)).toMatchObject({ reason, status: "refused" });
    await setWorkspaceWakePaused(layout, true);
    await refused("workspace-wake-paused");
    await setWorkspaceWakePaused(layout, false);
    setHold(store, TECH_ACTOR, { id: "tech-held", reason: "Paused.", scope: "crew" });
    await refused("recipient-hold-active");
    releaseHold(store, TECH_ACTOR, "tech-held");
    setHold(store, SENDER, { id: "app-held", reason: "Paused.", scope: "app:archies-dog-walks" });
    await refused("recipient-hold-active");
    releaseHold(store, SENDER, "app-held");
    const asker = { ...TECH_ACTOR, session: TECH_SESSION };
    openQuestion(store, asker, { id: "q-tech-1", title: "Proceed?" });
    await refused("recipient-question-pending");
    await refused("recipient-question-pending");
    expect(reports()).toEqual([]);
    expect(store.index.get("wake_failures", [TECH_CREW])).toBeUndefined();
    store.rebuild();
    expect(store.index.get("wake_failures", [TECH_CREW])).toBeUndefined();
    store.close();
  });

  it("never reports the recipient's own wakes", async () => {
    const { layout, reports, send, store } = await setup();
    breakWakeFile(layout, "game-coordinator");
    for (let n = 0; n < 4; n++) {
      // eslint-disable-next-line no-await-in-loop
      expect(await send("game-coordinator")).toMatchObject({ status: "failed" });
    }
    expect(reports()).toEqual([]);
    expect(store.index.get("wake_failures", ["game-coordinator"])).toMatchObject({ count: 4 });
  });

  it("reports to the root app's default crew and stores no report without a root app", async () => {
    const { layout, reports, restoreRootApp, root, send, store } = await setup({ rootApp: false });
    expect(workspaceCoordinator(layout)).toBeNull();
    breakWakeFile(layout, TECH_SESSION);
    for (let n = 0; n < 3; n++) {
      // eslint-disable-next-line no-await-in-loop
      await send(TECH_CREW);
    }
    expect(reports()).toEqual([]);
    expect(workspaceCoordinator(configure(root, withoutRootApp))).toBeNull();
    // A multi-crew app at the root reports to its defaultCrew.
    const multiCrew = configure(root, (apps) => {
      withoutRootApp(apps);
      apps[GAME] = { ...apps[GAME], defaultCrew: "gameplay", path: "." };
    });
    expect(workspaceCoordinator(multiCrew)).toBe(`${GAME}/gameplay`);
    // `./` names the root as `.` does, the rule status uses for owners outside every app.
    const slashed = configure(root, (apps) => {
      apps["game-coordinator"] = { ...apps["game-coordinator"], path: "./" };
    });
    expect(workspaceCoordinator(slashed)).toBe("game-coordinator");
    // A root app the registry does not bind receives nothing.
    const unregistered = configure(root, (apps) => {
      withoutRootApp(apps);
      apps.absent = { path: "." };
    });
    expect(workspaceCoordinator(unregistered)).toBeNull();
    expect(workspaceCoordinator(restoreRootApp())).toBe("game-coordinator");
    await send(TECH_CREW);
    expect(reports().map(({ id }) => id)).toEqual([wakeFailureReportId(TECH_CREW, 0)]);
    store.close();
  });
});
