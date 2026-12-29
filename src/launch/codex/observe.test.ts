import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { test, type TestContext } from "vitest";

import { lastAct } from "../../adapters/shared/kitAct.ts";
import { oweInstructions } from "../instructions/owedInstructions.ts";
import { marker, plan } from "../sessions/plan.ts";
import { coordinationKit, type FixtureSession, role } from "../testing/coordinationKit.ts";
import { writeSettings } from "../testing/settings.ts";
import type { Pane, Ports, ProcessInfo } from "../types.ts";
import { readWorkspaceSettings } from "../workspaceSettings.ts";
import { runObserve } from "./observe.ts";
import { installCodexPaneHook } from "./pane.ts";
import { codexTitleMatches, unnamedCodexTitle } from "./title.ts";

/** An existing file in place of the CLI. */
const CLI = fileURLToPath(import.meta.url);
const oldId = "12345678-1234-1234-1234-123456789abc";
const clearId = "01a29122-d011-7861-aae7-1cdc7be5dd3b";
const newId = "01a29122-d33d-7a31-b27a-a68780c4fc3b";
const otherId = "01a29122-e000-7a31-b27a-a68780c4fc3b";
const title = (id: string, label = id) => `${label} | ${id.slice(0, 29)}...`;

test("fresh full title is corroborated by the independent truncated thread ID", () => {
  assert.equal(unnamedCodexTitle(title(clearId)), clearId);
  assert.equal(unnamedCodexTitle(title(newId, clearId)), null);
  assert.equal(unnamedCodexTitle(title(newId, "name | arbitrary label")), null);
  assert.equal(codexTitleMatches(title(newId, "name | arbitrary label"), newId), true);
  assert.equal(codexTitleMatches(title(newId, clearId), newId), false);
  assert.equal(unnamedCodexTitle(clearId), null);
});

test("title event hook is pane-local, fixed to the stable CLI path and preserves an occupied slot", () => {
  const calls: string[][] = [];
  installCodexPaneHook(
    (args) => {
      calls.push(args);
      return "";
    },
    "%7",
    { cli: CLI, root: "/project/path with space" },
  );
  assert.equal(calls[0]![0], "show-options");
  assert.deepEqual(calls[3]!.slice(0, 5), [
    "set-hook",
    "-p",
    "-t",
    "%7",
    "pane-title-changed[1000]",
  ]);
  const died = calls.find(
    ([name, , , , event]) => name === "set-hook" && event === "pane-died[1000]",
  );
  assert.equal(died?.at(-1), calls[3]!.at(-1));
  assert.match(calls[3]!.at(-1)!, /observe\.test\.ts --workspace/);
  assert.match(calls[3]!.at(-1)!, / session observe --pane %7/);
  assert.doesNotMatch(calls[3]!.at(-1)!, /pane_title/);
  assert.match(calls[3]!.at(-1)!, />\/dev\/null 2>&1 \|\| :/);
  assert.throws(
    () => installCodexPaneHook(() => "occupied", "%7", { cli: CLI, root: "/project" }),
    /already occupied/,
  );
  assert.doesNotThrow(() =>
    installCodexPaneHook((args) => (args[1] === "-Apq" ? "pane-title-changed" : ""), "%7", {
      cli: CLI,
      root: "/project",
    }),
  );
  assert.throws(
    () =>
      installCodexPaneHook(
        (args) => (args[1] === "-Apq" ? 'pane-title-changed[0]* run-shell -b "user-hook"' : ""),
        "%7",
        { cli: CLI, root: "/project" },
      ),
    /shadow an inherited pane-title-changed hook/,
  );
});

/**
 * A verified Codex pane of the session kit, with switches for what fails and counts of what ran.
 */
function codexPane(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "observe-"));
  t.onTestFinished(() => rmSync(root, { recursive: true }));
  writeSettings(root, { tmuxSessionSuffix: "fixture" });
  const entry = role(
    "kit",
    { cwd: join(root, "kit") },
    { conversation: oldId },
    { conversation: otherId },
  );
  const [member] = entry.sessions as [FixtureSession];
  const state = { revision: 7, root, roles: [entry], codexControlSocket: "/fixture/socket" };
  const fixture = coordinationKit(state);
  const frontend: ProcessInfo = {
    pid: 123,
    cwd: entry.cwd,
    harness: "codex",
    conversation: oldId,
    mode: "auto",
    remoteRequested: true,
    threadTitleConfigured: true,
  };
  const processes = [frontend];
  const pane: Pane = {
    pane: "%7",
    tmuxSession: "codex-fixture",
    window: "kit",
    name: "kit",
    harness: "codex",
    conversation: oldId,
    marker: marker("kit", "codex", oldId),
    title: title(oldId, "kit"),
    frontends: [frontend],
  };
  const fail = {
    ...{ check: false, rebind: false, marker: false },
    ...{ grouping: false, busy: false, model: false },
  };
  const seen = { short: "", writes: 0, hook: "", transitions: 0 };
  const grouped: string[] = [];
  const events: string[] = [];
  const ports: Ports = {
    coordination: {
      ...fixture,
      sessionCheck: async (roles) => {
        if (fail.check) {
          throw new Error("fixture check failed");
        }
        return fixture.sessionCheck(roles);
      },
      rebindSession: async (reset) => {
        if (fail.rebind) {
          throw new Error("fixture rebind failed");
        }
        assert.deepEqual([reset.name, reset.from], ["kit", member.conversation]);
        seen.transitions++;
        await fixture.rebindSession(reset);
      },
      sendMessage: async (message) => {
        assert.equal(message.session, "kit");
        events.push(`sent to ${member.conversation}`);
        return fixture.sendMessage(message);
      },
    },
    entry: CLI,
    env: { CODEX_THREAD_ID: oldId },
    processes: () => processes,
    panes: () => [pane],
    tmux: (args) => {
      if (args[0] === "show-options") {
        if (args.at(-1) === "@codex-thread-short") {
          return seen.short;
        }
        if (args.at(-1) === "pane-title-changed[1000]") {
          return seen.hook;
        }
        return "";
      }
      if (args[0] === "display-message") {
        events.push(args.at(-1)!);
        return "";
      }
      assert.equal(args[0], "set-option");
      seen.writes++;
      assert.equal(args[3], "%7");
      const key = args[4];
      const value = args[5]!;
      if (key === "@codex-thread-short") {
        seen.short = value;
      }
      if (key === "@session-conversation") {
        pane.conversation = value;
      }
      if (key === "@session-marker") {
        if (fail.marker) {
          throw new Error("marker write failed");
        }
        pane.marker = value;
      }
      return "";
    },
    codexThreadName: async (_socket, id, name, verify) => {
      assert.equal(verify, true);
      assert.equal(name, "kit");
      if (pane.title === title(id, name)) {
        return "unchanged";
      }
      pane.title = title(id, name);
      return "set";
    },
    codexThreadModel: async (_socket, id, choice) => {
      if (fail.model) {
        throw new Error("model refused");
      }
      events.push(`model of ${id}: ${JSON.stringify(choice)}`);
    },
    codexThreadGrouping: async (socket, target, verify) => {
      assert.equal(socket, state.codexControlSocket);
      assert.deepEqual(target, {
        threadId: member.conversation,
        cwd: entry.cwd,
        root,
        earlierRoots: [],
      });
      await verify();
      grouped.push(target.threadId);
      events.push(`grouped ${target.threadId}`);
      if (fail.grouping) {
        throw new Error("grouping failed");
      }
      return fail.busy ? "deferred" : "set";
    },
  };
  return {
    entry,
    events,
    fail,
    fixture,
    frontend,
    grouped,
    pane,
    processes,
    observe: async () => JSON.parse(JSON.stringify(await runObserve(ports, { pane: "%7", root }))),
    root,
    seen,
    state,
  };
}

test("a verified pane shows its thread ID, and a repeat writes nothing", async (t) => {
  const { fail, observe, root, seen } = codexPane(t);
  fail.busy = true;
  const { group: busy, ...report } = await observe();
  assert.deepEqual(report, {
    ...{ schema: 5, pane: "%7", state: "verified" },
    ...{ session: "kit", address: "kit", conversation: oldId },
  });
  assert.deepEqual([busy.state, busy.directory], ["unverified", null]);
  fail.busy = false;
  assert.deepEqual((await observe()).group, { state: "verified", directory: root });
  assert.equal(seen.short, oldId.slice(-12));
  const { writes } = seen;
  assert.notEqual((await observe()).state, "unverified");
  assert.deepEqual([seen.writes, seen.transitions], [writes, 0]);
});

test("a pane or frontend that is not as a launch made it stays unverified", async (t) => {
  const { entry, frontend, observe, pane, root, seen } = codexPane(t);
  for (const [subject, change, undo] of [
    [pane, { dead: true }, { dead: false }],
    [frontend, { cwd: root }, { cwd: entry.cwd }],
    [frontend, { unreadable: "EACCES" }, { unreadable: undefined }],
    [frontend, { remoteRequested: false }, { remoteRequested: true }],
    [frontend, { threadTitleConfigured: undefined }, { threadTitleConfigured: true }],
  ] as [object, object, object][]) {
    Object.assign(subject, change);
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await observe()).state, "unverified", JSON.stringify(change));
    assert.equal(seen.short, "");
    Object.assign(subject, undo);
    // eslint-disable-next-line no-await-in-loop
    assert.notEqual((await observe()).state, "unverified");
    assert.equal(seen.short, oldId.slice(-12));
  }
  assert.equal(seen.transitions, 0);
});

test("a reset is recorded also when the settings have another mode than the launch had", async (t) => {
  const { frontend, observe, pane } = codexPane(t);
  frontend.mode = "bypass";
  pane.title = title(clearId);
  const { conversation, state } = await observe();
  assert.deepEqual([state, conversation], ["rebound", clearId]);
});

test("the end of a session outside the kit is recorded, unless another process runs it", async (t) => {
  const { frontend, observe, pane, processes, root } = codexPane(t);
  const act = () =>
    lastAct(join(root, ".coordination-kit/launch"), { conversation: oldId })?.act ?? null;
  Object.assign(pane, { dead: true, frontends: [] });
  assert.equal((await observe()).state, "unverified");
  assert.equal(act(), null);
  processes.splice(0);
  assert.equal((await observe()).state, "unverified");
  assert.equal(act(), "stopped");
  assert.equal(frontend.conversation, oldId);
});

test("a reset rebinds the session once, also after a failure, and sends the instructions last", async (t) => {
  const { events, fail, grouped, observe, pane, root, seen } = codexPane(t);
  assert.notEqual((await observe()).state, "unverified");
  pane.title = title(clearId);
  fail.rebind = true;
  await assert.rejects(observe(), /fixture rebind failed/);
  assert.deepEqual([seen.short, seen.transitions], ["", 0]);
  fail.rebind = false;
  fail.marker = true;
  await assert.rejects(observe(), /marker write failed/);
  assert.deepEqual([seen.short, seen.transitions], ["", 1]);
  fail.marker = false;
  assert.notEqual((await observe()).state, "unverified");
  assert.deepEqual([seen.short, seen.transitions], [clearId.slice(-12), 1]);
  assert.equal(pane.conversation, clearId);
  pane.title = title(newId);
  assert.notEqual((await observe()).state, "unverified");
  assert.deepEqual([seen.short, seen.transitions], [newId.slice(-12), 2]);
  assert.equal(pane.conversation, newId);
  assert.deepEqual(grouped, [oldId, clearId, newId]);
  // Only a reset gets the startup instructions, after the grouping, which a turn would defer.
  assert.deepEqual(events, [
    `grouped ${oldId}`,
    `grouped ${clearId}`,
    `sent to ${clearId}`,
    `grouped ${newId}`,
    `sent to ${newId}`,
  ]);
  // The record decides, also after another command renewed the markers.
  oweInstructions(join(root, ".coordination-kit/launch"), newId, { items: [], lost: [] });
  fail.grouping = true;
  await assert.rejects(observe(), /grouping failed/);
  assert.equal(
    events.at(-1),
    `sent to ${newId}`,
    "a failed grouping does not cost the instructions",
  );
});

test("a reset gets the configured model and effort, and a refusal costs no role", async (t) => {
  const { events, fail, observe, pane, root } = codexPane(t);
  const harnesses = { codex: { effort: "high", model: "gpt" } };
  writeSettings(root, { harnesses, tmuxSessionSuffix: "fixture" });
  await observe();
  assert.deepEqual(events, [`grouped ${oldId}`], "the first conversation keeps its own");
  pane.title = title(clearId);
  assert.equal((await observe()).warning, undefined);
  assert.equal(events[1], `model of ${clearId}: {"effort":"high","model":"gpt"}`);
  assert.equal(events.at(-1), `sent to ${clearId}`);
  const { length } = events;
  await observe();
  assert.deepEqual(events.slice(length), [`grouped ${clearId}`], "a repeat sets nothing");
  fail.model = true;
  pane.title = title(newId);
  const report = await observe();
  const warning = "Codex did not take the configured model and effort: model refused";
  assert.deepEqual([report.state, report.warning], ["rebound", warning]);
  assert.ok(events.includes(`coordination-kit: ${warning}`));
  assert.equal(events.at(-1), `sent to ${newId}`);
});

test("a title with another name or another session's conversation stays unverified", async (t) => {
  const { fixture, frontend, observe, pane, root, seen } = codexPane(t);
  assert.notEqual((await observe()).state, "unverified");
  const list = fixture.sessionList();
  const settings = readWorkspaceSettings(root);
  assert.equal(plan(list, { names: ["kit"], settings }, [pane], [frontend])[0]?.state, "live");
  pane.title = title(clearId, "unrelated name");
  assert.equal(plan(list, { names: ["kit"], settings }, [pane], [frontend])[0]?.state, "blocked");
  assert.equal((await observe()).state, "unverified");
  assert.equal(seen.short, "");
  // Another session of the role shows its conversation in the same directory.
  pane.title = title(otherId);
  assert.equal((await observe()).state, "unverified");
  assert.equal(seen.transitions, 0);
  pane.title = title(oldId, "kit");
  assert.notEqual((await observe()).state, "unverified");
  assert.equal(seen.short, oldId.slice(-12));
});

test("a pane is the session's in any tmux session, and another root's of the same name is not", async (t) => {
  const { observe, pane, seen } = codexPane(t);
  pane.tmuxSession = "codex";
  assert.equal((await observe()).state, "verified");
  const writes = seen.writes;
  Object.assign(pane, { conversation: clearId, marker: marker("kit", "codex", clearId) });
  assert.equal((await observe()).state, "unmanaged");
  assert.equal(seen.writes, writes);
});

test("a failed session check or a session that left clears the thread ID, only in an owned pane", async (t) => {
  const { fail, observe, root, seen, state } = codexPane(t);
  assert.notEqual((await observe()).state, "unverified");
  installCodexPaneHook(
    (args) => {
      if (args[0] === "set-hook") {
        seen.hook = args.at(-1)!;
      }
      return "";
    },
    "%7",
    { cli: CLI, root },
  );
  fail.check = true;
  await assert.rejects(observe(), /fixture check failed/);
  assert.equal(seen.short, "");
  fail.check = false;
  assert.notEqual((await observe()).state, "unverified");
  assert.equal(seen.short, oldId.slice(-12));
  state.roles.splice(0);
  assert.notEqual((await observe()).state, "unverified");
  assert.equal(seen.short, "");
  // An unrelated pane without the exact installed hook is outside the mutation scope.
  seen.hook = "other";
  seen.short = "unrelated";
  assert.notEqual((await observe()).state, "unverified");
  assert.equal(seen.short, "unrelated");
});
