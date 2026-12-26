import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test, type TestContext } from "vitest";

import { installCodexPaneHook } from "./pane.ts";
import { codexTitleMatches, unnamedCodexTitle } from "./title.ts";
import { normaliseCrewList } from "../coordinationCli.ts";
import { oweInstructions } from "../instructions/owedInstructions.ts";
import { runRebind } from "./rebind.ts";
import { marker, plan } from "../sessions/plan.ts";
import { parseCommand } from "../testing/command.ts";
import { coordinationKit, crew, type FixtureSession } from "../testing/coordinationKit.ts";
import type { Pane, Ports, ProcessInfo } from "../types.ts";
import { readWorkspaceSettings } from "../workspaceSettings.ts";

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
    "/project/path with space",
  );
  assert.equal(calls[0]![0], "show-options");
  assert.deepEqual(calls[3]!.slice(0, 5), [
    "set-hook",
    "-p",
    "-t",
    "%7",
    "pane-title-changed[1000]",
  ]);
  assert.match(calls[3]!.at(-1)!, /workspace-kit\/dist\/cli\.js/);
  assert.match(calls[3]!.at(-1)!, /'rebind' '--pane' '%7'/);
  assert.doesNotMatch(calls[3]!.at(-1)!, /pane_title/);
  assert.match(calls[3]!.at(-1)!, />\/dev\/null 2>&1 \|\| :/);
  assert.throws(() => installCodexPaneHook(() => "occupied", "%7", "/project"), /already occupied/);
  assert.doesNotThrow(() =>
    installCodexPaneHook(
      (args) => (args[1] === "-Apq" ? "pane-title-changed" : ""),
      "%7",
      "/project",
    ),
  );
  assert.throws(
    () =>
      installCodexPaneHook(
        (args) => (args[1] === "-Apq" ? 'pane-title-changed[0]* run-shell -b "user-hook"' : ""),
        "%7",
        "/project",
      ),
    /shadow an inherited title hook/,
  );
});

/** A verified Codex pane of the session kit, with switches for what fails and counts of what ran. */
function codexPane(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "wk-rebind-"));
  t.onTestFinished(() => rmSync(root, { recursive: true }));
  writeFileSync(
    join(root, "workspace-kit.json"),
    JSON.stringify({ schema: 7, tmuxSessionSuffix: "fixture" }),
  );
  const entry = crew(
    "kit",
    { cwd: join(root, "kit"), codexNativeCwd: root },
    { conversation: oldId },
    { conversation: otherId },
  );
  const [member] = entry.sessions as [FixtureSession];
  const state = { revision: 7, crews: [entry], codexControlSocket: "/fixture/socket" };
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
  const fail = { check: false, receipt: false, marker: false, grouping: false, busy: false };
  const seen = { short: "", writes: 0, hook: "", transitions: 0 };
  const grouped: string[] = [];
  const events: string[] = [];
  const output: string[] = [];
  const ports: Ports = {
    ck: (workspace, args, env) => {
      if (fail.check && args.slice(0, 2).join(" ") === "crew check") {
        return { status: 2, stderr: "fixture check failed" };
      }
      if (args.slice(0, 2).join(" ") === "msg send") {
        assert.deepEqual(args.slice(2, 4), ["--session", "kit"]);
        events.push(`sent to ${member.conversation}`);
      }
      if (args.slice(0, 2).join(" ") !== "session rebind") {
        return fixture(workspace, args, env);
      }
      const from = args[4]!;
      const to = args[6]!;
      const receipt = (schema: number, revision: number) => ({
        status: 0,
        stdout: JSON.stringify({
          schema,
          harness: "codex",
          duplicate: false,
          registry: { revision },
          session: "kit",
          crew: "kit",
          conversation: to,
          bound: true,
          replaced: { from, revision },
        }),
      });
      if (fail.receipt) {
        return receipt(2, state.revision + 1);
      }
      assert.equal(args[2], "kit");
      assert.equal(from, member.conversation);
      assert.equal(env?.CODEX_THREAD_ID, undefined);
      seen.transitions++;
      member.conversation = to;
      member.codexResetFrom.push(from);
      state.revision++;
      return receipt(1, state.revision);
    },
    env: { CODEX_THREAD_ID: oldId },
    processes: () => [frontend],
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
    codexThreadGrouping: async (socket, target, verify) => {
      assert.equal(socket, state.codexControlSocket);
      assert.deepEqual(target, {
        threadId: member.conversation,
        cwd: entry.cwd,
        nativeCwd: root,
        root,
      });
      verify();
      grouped.push(target.threadId);
      events.push(`grouped ${target.threadId}`);
      if (fail.grouping) {
        throw new Error("grouping failed");
      }
      return fail.busy ? "deferred" : "set";
    },
    output: (value) => output.push(value),
  };
  const request = parseCommand(["rebind", "--root", root, "--pane", "%7"]);
  return {
    entry,
    events,
    fail,
    fixture,
    frontend,
    grouped,
    output,
    pane,
    rebind: () => runRebind(ports, request),
    root,
    seen,
    state,
  };
}

test("a verified pane shows its thread ID, and a repeat writes nothing", async (t) => {
  const { fail, output, rebind, root, seen } = codexPane(t);
  fail.busy = true;
  assert.equal(await rebind(), 0);
  const { group: busy, ...report } = JSON.parse(output.at(-1)!);
  assert.deepEqual(report, {
    ...{ schema: 4, pane: "%7", state: "verified" },
    ...{ session: "kit", crew: "kit", conversation: oldId },
  });
  assert.deepEqual([busy.state, busy.directory], ["unverified", null]);
  fail.busy = false;
  assert.equal(await rebind(), 0);
  assert.deepEqual(JSON.parse(output.at(-1)!).group, { state: "verified", directory: root });
  assert.equal(seen.short, oldId.slice(-12));
  const { writes } = seen;
  assert.equal(await rebind(), 0);
  assert.deepEqual([seen.writes, seen.transitions], [writes, 0]);
});

test("a pane or frontend that is not as Workspace Kit launched it stays unverified", async (t) => {
  const { entry, frontend, output, pane, rebind, root, seen } = codexPane(t);
  for (const [subject, change, undo] of [
    [pane, { dead: true }, { dead: false }],
    [frontend, { cwd: root }, { cwd: entry.cwd }],
    [frontend, { unreadable: "EACCES" }, { unreadable: undefined }],
    [frontend, { remoteRequested: false }, { remoteRequested: true }],
    [frontend, { threadTitleConfigured: undefined }, { threadTitleConfigured: true }],
    [frontend, { mode: "bypass" }, { mode: "auto" }],
  ] as [object, object, object][]) {
    Object.assign(subject, change);
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await rebind(), 1, JSON.stringify(change));
    assert.equal(seen.short, "");
    assert.match(output.at(-1)!, /unverified/);
    Object.assign(subject, undo);
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await rebind(), 0);
    assert.equal(seen.short, oldId.slice(-12));
  }
  assert.equal(seen.transitions, 0);
});

test("a reset rebinds the session once, also after a failure, and sends the instructions last", async (t) => {
  const { events, fail, grouped, pane, rebind, root, seen } = codexPane(t);
  assert.equal(await rebind(), 0);
  pane.title = title(clearId);
  fail.receipt = true;
  await assert.rejects(rebind(), /did not confirm the exact Codex rebind/);
  assert.deepEqual([seen.short, seen.transitions], ["", 0]);
  fail.receipt = false;
  fail.marker = true;
  await assert.rejects(rebind(), /marker write failed/);
  assert.deepEqual([seen.short, seen.transitions], ["", 1]);
  fail.marker = false;
  assert.equal(await rebind(), 0);
  assert.deepEqual([seen.short, seen.transitions], [clearId.slice(-12), 1]);
  assert.equal(pane.conversation, clearId);
  pane.title = title(newId);
  assert.equal(await rebind(), 0);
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
  oweInstructions(join(root, ".workspace-kit"), newId, { items: [], lost: [] });
  fail.grouping = true;
  await assert.rejects(rebind(), /grouping failed/);
  assert.equal(
    events.at(-1),
    `sent to ${newId}`,
    "a failed grouping does not cost the instructions",
  );
});

test("a title with another name or another session's conversation stays unverified", async (t) => {
  const { fixture, frontend, output, pane, rebind, root, seen } = codexPane(t);
  assert.equal(await rebind(), 0);
  const list = normaliseCrewList(JSON.parse(fixture(root, ["crew", "list"]).stdout!));
  const settings = readWorkspaceSettings(root);
  assert.equal(plan(list, { names: ["kit"], settings }, [pane], [frontend])[0]?.state, "live");
  pane.title = title(clearId, "unrelated name");
  assert.equal(plan(list, { names: ["kit"], settings }, [pane], [frontend])[0]?.state, "blocked");
  assert.equal(await rebind(), 1);
  assert.equal(seen.short, "");
  assert.match(output.at(-1)!, /unverified/);
  // Another session of the crew shows its conversation in the same directory.
  pane.title = title(otherId);
  assert.equal(await rebind(), 1);
  assert.equal(seen.transitions, 0);
  pane.title = title(oldId, "kit");
  assert.equal(await rebind(), 0);
  assert.equal(seen.short, oldId.slice(-12));
});

test("a failed crew check or a session that left clears the thread ID, only in an owned pane", async (t) => {
  const { fail, rebind, root, seen, state } = codexPane(t);
  assert.equal(await rebind(), 0);
  installCodexPaneHook(
    (args) => {
      if (args[0] === "set-hook") {
        seen.hook = args.at(-1)!;
      }
      return "";
    },
    "%7",
    root,
  );
  fail.check = true;
  await assert.rejects(rebind(), /fixture check failed/);
  assert.equal(seen.short, "");
  fail.check = false;
  assert.equal(await rebind(), 0);
  assert.equal(seen.short, oldId.slice(-12));
  state.crews.splice(0);
  assert.equal(await rebind(), 0);
  assert.equal(seen.short, "");
  // An unrelated pane without the exact installed hook is outside the mutation scope.
  seen.hook = "other";
  seen.short = "unrelated";
  assert.equal(await rebind(), 0);
  assert.equal(seen.short, "unrelated");
});
