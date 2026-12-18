import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { wakeFilePath } from "../../adapters/claude/wakeFile.ts";
import { NativeTimeout } from "../../adapters/codex/rpc.ts";
import { type Layout, loadLayout } from "../../core/configuration/layout.ts";
import { setWorkspaceWakePaused } from "../../core/configuration/workspaceWake.ts";
import { coordinatorConfig, TEST_CONTEXT, writeFixtureJson } from "../../core/testFixtures.ts";
import { Store } from "../db.ts";
import { openQuestion, releaseHold, setHold } from "../decisions/questions.ts";
import { ART, COORDINATOR, fakeCodex, GAME, storeFixture, TECH } from "../testStore.ts";
import type { WakeGuard } from "../types.ts";
import { messageRows, messageStatus, readInbox, sendMessage } from "./messages.ts";
import { wakeFailureReportId, workspaceCoordinator } from "./recovery.ts";
import { type WakePorts, wakeRecipient, wakeState } from "./wake.ts";

const SENDER = { nativeId: COORDINATOR, role: "game-coordinator" };
const TECH_ACTOR = { nativeId: TECH, role: "archies-dog-walks/tech" };
const TECH_ROLE = TECH_ACTOR.role;
const ART_ROLE = "archies-dog-walks/art";

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

/** Write the fixture configuration with `change` applied to its apps, and reload the layout. */
function configure(
  root: string,
  change: (apps: Record<string, Record<string, unknown>>) => void = () => undefined,
  extra: Record<string, unknown> = {},
): Layout {
  const config = coordinatorConfig() as { apps: Record<string, Record<string, unknown>> };
  change(config.apps);
  writeFixtureJson(join(root, "coordination-kit.json"), { ...config, ...extra });
  return loadLayout(root);
}

/** Move the root app away from `.`, so the workspace has no report recipient. */
function withoutRootApp(apps: Record<string, Record<string, unknown>>): void {
  apps["game-coordinator"] = { path: "../game-coordinator" };
}

/** Make the role's Claude wake file unwritable, so each Claude wake fails. */
function breakWakeFile(layout: Layout, role: string): void {
  mkdirSync(wakeFilePath(layout, role), { recursive: true });
}

function setup(options: { rootApp?: boolean; ports?: WakePorts } = {}) {
  const fixture = storeFixture();
  let layout = options.rootApp === false ? configure(fixture.root, withoutRootApp) : fixture.layout;
  const store = Store.forLayout(TEST_CONTEXT, layout);
  let n = 0;
  const send = async (to: string) => {
    n++;
    sendMessage(store, SENDER, { body: `Original ${n}.`, id: uuid(n), to });
    return wakeRecipient(
      {
        env: {},
        layout,
        store,
        ...(options.ports ? { ports: options.ports } : {}),
      },
      to,
    );
  };
  const reports = () =>
    messageRows(store, "game-coordinator").filter(
      (row) => row.from_role === "coordination-kit/watchdog",
    );
  const restoreRootApp = () => (layout = configure(fixture.root));
  return { ...fixture, layout, reports, restoreRootApp, send, store };
}

describe("wake recovery", () => {
  it("clears a failed Claude wake so the next stored original retries one wake", async () => {
    const { layout, send, store } = setup();
    breakWakeFile(layout, TECH_ROLE);
    expect(await send(TECH_ROLE)).toMatchObject({ status: "failed" });
    expect(wakeState(store, TECH_ROLE)).toEqual({ outstanding: null, pending: true });
    expect(await send(TECH_ROLE)).toMatchObject({ status: "failed" });
    store.rebuild();
    expect(wakeState(store, TECH_ROLE)).toEqual({ outstanding: null, pending: true });
  });

  it("keeps an ambiguous Codex wake outstanding, so later sends coalesce", async () => {
    const codex = fakeCodex(ART, () => {
      throw new NativeTimeout("unknown outcome");
    });
    const { send, store } = setup({ ports: { connect: () => Promise.resolve(codex.client) } });
    const first = await send(ART_ROLE);
    expect(first).toMatchObject({ status: "ambiguous" });
    expect(await send(ART_ROLE)).toEqual({ status: "coalesced", wake: first.wake });
    expect(store.index.get("wake_failures", [ART_ROLE])).toBeUndefined();
  });

  it("reports a role once after three failed or unexpectedly guarded wakes, and a pull resets the streak", async () => {
    const clear: WakeGuard = { status: "clear" };
    let gate = clear;
    const storeGuard = (_store: Store, role: string) => (role === TECH_ROLE ? gate : clear);
    const { layout, reports, send, store } = setup({ ports: { storeGuard } });
    breakWakeFile(layout, TECH_ROLE);
    const failed = [await send(TECH_ROLE), await send(TECH_ROLE)];
    expect(reports()).toEqual([]);
    // A wake guarded for a reason outside the recipient's own state counts toward the same streak.
    gate = { reason: "delivery-gate-closed", status: "blocked" };
    const guarded = await send(TECH_ROLE);
    expect(guarded).toMatchObject({ reason: "delivery-gate-closed", status: "guarded" });
    const wakes = [...failed, guarded].map(({ wake }) => wake!);
    const first = wakeFailureReportId(TECH_ROLE, 0);
    expect(reports().map(({ id }) => id)).toEqual([first]);
    const report = messageRows(store, "game-coordinator").find(({ id }) => id === first)!;
    expect(report.body).toContain(`Wakes for ${TECH_ROLE} keep failing: 3 guarded or failed`);
    // The reserved watchdog sender: verified, never a registry role.
    expect(store.eventAt(Number(report.sent_seq))?.actor).toEqual({
      nativeId: null,
      role: "coordination-kit/watchdog",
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
        { kind: "role", ref: TECH_ROLE },
        { kind: "wake", ref: wakes[0] },
        { kind: "message", ref: uuid(3) },
      ]),
    );
    // The coordinator gets one wake for the report.
    expect(
      store.index.rows("wakes").filter(({ role }) => role === "game-coordinator"),
    ).toMatchObject([{ outcome: "accepted" }]);

    await send(TECH_ROLE);
    expect(reports()).toHaveLength(1);

    readInbox(store, TECH_ACTOR);
    const epoch = store.head().seq;
    await send(TECH_ROLE);
    await send(TECH_ROLE);
    expect(reports()).toHaveLength(1);
    await send(TECH_ROLE);
    expect(reports().map(({ id }) => id)).toEqual([first, wakeFailureReportId(TECH_ROLE, epoch)]);

    const projected = store.index.get("wake_failures", [TECH_ROLE]);
    store.index.remove("wake_failures", [TECH_ROLE]);
    store.rebuild();
    expect(store.index.get("wake_failures", [TECH_ROLE])).toEqual(projected);
  });

  it("never counts wakes guarded by the recipient's own question, a covering hold or a wake pause", async () => {
    const { layout, reports, send, store } = setup();
    const guarded = async (reason: string) =>
      expect(await send(TECH_ROLE)).toMatchObject({ reason, status: "guarded" });
    await setWorkspaceWakePaused(layout, true);
    await guarded("workspace-wake-paused");
    await setWorkspaceWakePaused(layout, false);
    setHold(store, TECH_ACTOR, { id: "tech-held", reason: "Paused.", scope: "role" });
    await guarded("recipient-hold-active");
    releaseHold(store, TECH_ACTOR, "tech-held");
    setHold(store, SENDER, { id: "app-held", reason: "Paused.", scope: "app:archies-dog-walks" });
    await guarded("recipient-hold-active");
    releaseHold(store, SENDER, "app-held");
    openQuestion(store, TECH_ACTOR, { id: "q-tech-1", title: "Proceed?" });
    await guarded("recipient-question-pending");
    await guarded("recipient-question-pending");
    expect(reports()).toEqual([]);
    expect(store.index.get("wake_failures", [TECH_ROLE])).toBeUndefined();
    store.rebuild();
    expect(store.index.get("wake_failures", [TECH_ROLE])).toBeUndefined();
    store.close();
  });

  it("never reports the recipient's own wakes", async () => {
    const { layout, reports, send, store } = setup();
    breakWakeFile(layout, "game-coordinator");
    for (let n = 0; n < 4; n++) {
      // eslint-disable-next-line no-await-in-loop
      expect(await send("game-coordinator")).toMatchObject({ status: "failed" });
    }
    expect(reports()).toEqual([]);
    expect(store.index.get("wake_failures", ["game-coordinator"])).toMatchObject({ count: 4 });
  });

  it("reports to the root app's default role and stores no report without a root app", async () => {
    const { layout, reports, restoreRootApp, root, send, store } = setup({ rootApp: false });
    expect(workspaceCoordinator(layout)).toBeNull();
    breakWakeFile(layout, TECH_ROLE);
    for (let n = 0; n < 3; n++) {
      // eslint-disable-next-line no-await-in-loop
      await send(TECH_ROLE);
    }
    expect(reports()).toEqual([]);
    // The deprecated coordinator is ignored, with or without a root app.
    const ignored = { coordinator: "game-coordinator" };
    expect(workspaceCoordinator(configure(root, withoutRootApp, ignored))).toBeNull();
    expect(workspaceCoordinator(configure(root, () => undefined, { coordinator: TECH_ROLE }))).toBe(
      "game-coordinator",
    );
    // A multi-role app at the root reports to its defaultRole.
    const multiRole = configure(root, (apps) => {
      withoutRootApp(apps);
      apps[GAME] = { ...apps[GAME], defaultRole: "gameplay", path: "." };
    });
    expect(workspaceCoordinator(multiRole)).toBe(`${GAME}/gameplay`);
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
    await send(TECH_ROLE);
    expect(reports().map(({ id }) => id)).toEqual([wakeFailureReportId(TECH_ROLE, 0)]);
    store.close();
  });
});
