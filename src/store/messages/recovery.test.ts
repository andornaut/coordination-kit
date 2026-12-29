import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import { runningClient } from "../../adapters/claude/testFixture.ts";
import { wakeFilePath } from "../../adapters/shared/wakeFile.ts";
import { type Layout, loadLayout } from "../../core/configuration/layout.ts";
import { setWorkspaceWakePaused } from "../../core/configuration/workspaceWake.ts";
import { coordinatorConfig, TEST_CONTEXT, writeFixtureJson } from "../../core/testFixtures.ts";
import { Store } from "../db.ts";
import { openQuestion } from "../decisions/questions.ts";
import { COORDINATOR, GAME, replayed, storeFixture, TECH } from "../testStore.ts";
import { messageRows, messageStatus, sendMessage } from "./messages.ts";
import { wakeFailureReportId, workspaceCoordinator } from "./recovery.ts";
import { takeAll } from "./testMessages.ts";
import { outstandingWake, wakeRecipient } from "./wake.ts";

const SENDER = { conversation: COORDINATOR, address: "game-coordinator" };
const TECH_ACTOR = { conversation: TECH, address: "archies-dog-walks/tech" };
const TECH_ADDRESS = TECH_ACTOR.address;
const TECH_SESSION = "archie-tech";

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

/** Write the fixture configuration with `change` applied to its projects, and reload the layout. */
function configure(
  root: string,
  change: (projects: Record<string, Record<string, unknown>>) => void = () => undefined,
): Layout {
  const config = coordinatorConfig() as { projects: Record<string, Record<string, unknown>> };
  change(config.projects);
  writeFixtureJson(join(root, "coordination-kit.json"), config);
  return loadLayout(root);
}

/** Move the root project away from `.`, so the workspace has no report recipient. */
function withoutRootProject(projects: Record<string, Record<string, unknown>>): void {
  projects["game-coordinator"] = { ...projects["game-coordinator"], path: "../game-coordinator" };
}

/** Make the session's Claude wake file unwritable, so each Claude wake fails. */
function breakWakeFile(layout: Layout, session: string): void {
  mkdirSync(wakeFilePath(layout, session), { recursive: true });
}

/** The store fixture with connected sessions of the tech role and the coordinator. */
async function setup(options: { rootProject?: boolean } = {}) {
  const fixture = storeFixture();
  await runningClient(fixture.layout, TECH_SESSION);
  await runningClient(fixture.layout, "game-coordinator");
  let layout =
    options.rootProject === false ? configure(fixture.root, withoutRootProject) : fixture.layout;
  const store = Store.forLayout(TEST_CONTEXT, layout);
  let n = 0;
  const send = async (to: string) => {
    n++;
    sendMessage(store, SENDER, { body: `Hello ${n}.`, id: uuid(n), to });
    return wakeRecipient({ env: {}, layout, store }, to);
  };
  const reports = () =>
    messageRows(store, "game-coordinator").filter(
      (row) => row.from_address === "coordination-kit/watchdog",
    );
  const restoreRootProject = () => (layout = configure(fixture.root));
  return { ...fixture, layout, reports, restoreRootProject, send, store };
}

describe("wake recovery", () => {
  it("clears a failed Claude wake so the next stored message retries one wake", async () => {
    const { layout, send, store } = await setup();
    breakWakeFile(layout, TECH_SESSION);
    expect(await send(TECH_ADDRESS)).toMatchObject({ status: "failed" });
    expect(
      outstandingWake(store, TECH_ADDRESS, { conversation: TECH, session: TECH_SESSION }),
    ).toBeNull();
    expect(await send(TECH_ADDRESS)).toMatchObject({ status: "failed" });
    expect(
      outstandingWake(replayed(store), TECH_ADDRESS, { conversation: TECH, session: TECH_SESSION }),
    ).toBeNull();
  });

  it("reports a role once after three failed or unexpectedly refused wakes, and a pull resets the streak", async () => {
    const { layout, reports, send, store } = await setup();
    breakWakeFile(layout, TECH_SESSION);
    // A message for information only is no unread message of the report.
    sendMessage(store, SENDER, { body: "FYI.", fyi: true, id: uuid(99), to: TECH_ADDRESS });
    const failed = [await send(TECH_ADDRESS), await send(TECH_ADDRESS)];
    expect(reports()).toEqual([]);
    // A wake refused for a reason outside the recipient's own state counts toward the same streak:
    // here no wake service answers.
    vi.stubEnv("COORDINATION_KIT_SERVICE_SOCKET", join(layout.root, "none.sock"));
    onTestFinished(() => void vi.unstubAllEnvs());
    rmSync(wakeFilePath(layout, TECH_SESSION), { force: true, recursive: true });
    const refused = await send(TECH_ADDRESS);
    expect(refused).toMatchObject({ status: "refused" });
    expect(store.index.get("wakes", [refused.wake!])).toMatchObject({
      detail: "wake-service-unreachable",
      outcome: "refused",
    });
    const wakes = [...failed, refused].map(({ wake }) => wake!);
    const first = wakeFailureReportId(TECH_ADDRESS, null);
    expect(reports().map(({ id }) => id)).toEqual([first]);
    const report = messageRows(store, "game-coordinator").find(({ id }) => id === first)!;
    expect(report.body).toContain(`Wakes for ${TECH_ADDRESS} keep failing: 3 refused or failed`);
    // The reserved watchdog sender: verified, never a registry role.
    expect(store.eventAt(Number(report.sent_seq))?.actor).toEqual({
      conversation: null,
      address: "coordination-kit/watchdog",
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
        { kind: "address", ref: TECH_ADDRESS },
        { kind: "wake", ref: wakes[0] },
        { kind: "message", ref: uuid(3) },
      ]),
    );
    // The report wakes the coordinator once, also refused while no service answers.
    expect(
      store.index.rows("wakes").filter(({ address }) => address === "game-coordinator"),
    ).toMatchObject([{ outcome: "refused" }]);

    await send(TECH_ADDRESS);
    expect(reports()).toHaveLength(1);

    takeAll(store, TECH_ACTOR);
    const epoch = store.events({ kinds: ["msg.taken"] }).at(-1)!.key;
    await send(TECH_ADDRESS);
    await send(TECH_ADDRESS);
    expect(reports()).toHaveLength(1);
    await send(TECH_ADDRESS);
    expect(reports().map(({ id }) => id)).toEqual([
      first,
      wakeFailureReportId(TECH_ADDRESS, epoch),
    ]);

    expect(replayed(store).index.get("wake_failures", [TECH_ADDRESS])).toEqual(
      store.index.get("wake_failures", [TECH_ADDRESS]),
    );
  });

  it("never counts wakes refused by the recipient's own question or a wake pause", async () => {
    const { layout, reports, send, store } = await setup();
    const refused = async (reason: string) =>
      expect(await send(TECH_ADDRESS)).toMatchObject({ reason, status: "refused" });
    await setWorkspaceWakePaused(layout, true);
    await refused("workspace-wake-paused");
    await setWorkspaceWakePaused(layout, false);
    const asker = { ...TECH_ACTOR, session: TECH_SESSION };
    openQuestion(store, asker, { id: "q-tech-1", title: "Proceed?" });
    await refused("recipient-question-pending");
    await refused("recipient-question-pending");
    expect(reports()).toEqual([]);
    expect(store.index.get("wake_failures", [TECH_ADDRESS])).toBeUndefined();
    expect(replayed(store).index.get("wake_failures", [TECH_ADDRESS])).toBeUndefined();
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

  it("reports to the root project's default role and stores no report without a root project", async () => {
    const { layout, reports, restoreRootProject, root, send, store } = await setup({
      rootProject: false,
    });
    expect(workspaceCoordinator(layout)).toBeNull();
    breakWakeFile(layout, TECH_SESSION);
    for (let n = 0; n < 3; n++) {
      // eslint-disable-next-line no-await-in-loop
      await send(TECH_ADDRESS);
    }
    expect(reports()).toEqual([]);
    expect(workspaceCoordinator(configure(root, withoutRootProject))).toBeNull();
    // A multi-role project at the root reports to its defaultRole.
    const multiRole = configure(root, (projects) => {
      withoutRootProject(projects);
      projects[GAME] = { ...projects[GAME], defaultRole: "gameplay", path: "." };
    });
    expect(workspaceCoordinator(multiRole)).toBe(`${GAME}/gameplay`);
    // `./` names the root as `.` does, the rule status uses for owners outside every project.
    const slashed = configure(root, (projects) => {
      projects["game-coordinator"] = { ...projects["game-coordinator"], path: "./" };
    });
    expect(workspaceCoordinator(slashed)).toBe("game-coordinator");
    // The configured coordinator receives them instead of the project at the root.
    const { config } = restoreRootProject();
    expect(workspaceCoordinator({ ...layout, config: { ...config, coordinator: GAME } })).toBe(
      TECH_ADDRESS,
    );
    // A root project the registry does not bind receives nothing.
    const unregistered = configure(root, (projects) => {
      withoutRootProject(projects);
      projects.absent = { path: "." };
    });
    expect(workspaceCoordinator(unregistered)).toBeNull();
    expect(workspaceCoordinator(restoreRootProject())).toBe("game-coordinator");
    await send(TECH_ADDRESS);
    expect(reports().map(({ id }) => id)).toEqual([wakeFailureReportId(TECH_ADDRESS, null)]);
    store.close();
  });
});
