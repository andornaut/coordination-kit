import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test } from "vitest";

import { installCodexPaneHook } from "./codex-pane.ts";
import { codexTitleMatches, unnamedCodexTitle } from "./codex-title.ts";
import { normaliseCrewList } from "./coordination-cli.ts";
import { oweInstructions } from "./owed-instructions.ts";
import { runRebind } from "./rebind.ts";
import { marker, plan } from "./session-plan.ts";
import { parseCommand } from "./testing/command.ts";
import { coordinationKit, crew, type FixtureSession } from "./testing/coordination-kit.ts";
import type { Pane, Ports, ProcessInfo } from "./types.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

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

test("managed pane resets exact IDs, repairs partial receipt, and clears unknown tails", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wk-rebind-"));
  t.onTestFinished(() => rmSync(root, { recursive: true }));
  writeFileSync(
    join(root, "workspace-kit.json"),
    JSON.stringify({ schema: 6, tmuxSessionSuffix: "fixture" }),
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
  let short = "";
  let writes = 0;
  let hook = "";
  let failCheck = false;
  let malformed = false;
  let transitions = 0;
  let failMarker = false;
  let failGrouping = false;
  const grouped: string[] = [];
  const events: string[] = [];
  const output: string[] = [];
  const ports: Ports = {
    ck: (workspace, args, env) => {
      if (failCheck && args.slice(0, 2).join(" ") === "crew check") {
        return { status: 2, stderr: "fixture check failed" };
      }
      if (args.slice(0, 2).join(" ") === "msg send") {
        assert.deepEqual(args.slice(2, 4), ["--session", "kit"]);
        events.push(`sent to ${member.conversation}`);
      }
      if (args.slice(0, 2).join(" ") !== "session rebind") {
        return fixture(workspace, args, env);
      }
      if (malformed) {
        return { status: 0, stdout: JSON.stringify({ schema: 2 }) };
      }
      const from = args[4]!;
      const to = args[6]!;
      assert.equal(args[2], "kit");
      assert.equal(from, member.conversation);
      assert.equal(env?.CODEX_THREAD_ID, undefined);
      transitions++;
      member.conversation = to;
      member.codexResetFrom.push(from);
      state.revision++;
      return {
        status: 0,
        stdout: JSON.stringify({
          schema: 1,
          harness: "codex",
          duplicate: false,
          registry: { revision: state.revision },
          session: "kit",
          crew: "kit",
          conversation: to,
          bound: true,
          replaced: { from, revision: state.revision },
        }),
      };
    },
    env: { CODEX_THREAD_ID: oldId },
    processes: () => [frontend],
    panes: () => [pane],
    tmux: (args) => {
      if (args[0] === "show-options") {
        if (args.at(-1) === "@codex_thread_short") {
          return short;
        }
        if (args.at(-1) === "pane-title-changed[1000]") {
          return hook;
        }
        return "";
      }
      assert.equal(args[0], "set-option");
      writes++;
      assert.equal(args[3], "%7");
      const key = args[4];
      const value = args[5]!;
      if (key === "@codex_thread_short") {
        short = value;
      }
      if (key === "@session-conversation") {
        pane.conversation = value;
      }
      if (key === "@session-marker") {
        if (failMarker) {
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
      });
      verify();
      grouped.push(target.threadId);
      events.push(`grouped ${target.threadId}`);
      if (failGrouping) {
        throw new Error("grouping failed");
      }
      return "set";
    },
    output: (value) => output.push(value),
  };
  const request = parseCommand(["rebind", "--root", root, "--pane", "%7"]);
  assert.equal(await runRebind(ports, request), 0);
  assert.equal(short, oldId.slice(-12));
  const initialWrites = writes;
  assert.equal(await runRebind(ports, request), 0);
  assert.equal(writes, initialWrites);
  pane.title = title(clearId);
  malformed = true;
  await assert.rejects(runRebind(ports, request), /did not confirm the exact Codex rebind/);
  assert.equal(short, "");
  assert.equal(transitions, 0);
  malformed = false;
  failMarker = true;
  await assert.rejects(runRebind(ports, request), /marker write failed/);
  assert.equal(short, "");
  assert.equal(transitions, 1);
  failMarker = false;
  assert.equal(await runRebind(ports, request), 0);
  assert.equal(transitions, 1);
  assert.equal(pane.conversation, clearId);
  assert.equal(short, clearId.slice(-12));
  pane.title = title(newId);
  assert.equal(await runRebind(ports, request), 0);
  assert.equal(transitions, 2);
  assert.equal(pane.conversation, newId);
  assert.equal(short, newId.slice(-12));
  assert.deepEqual(grouped, [oldId, oldId, clearId, newId]);
  // Only a reset gets the startup instructions, after the grouping, which a turn would defer.
  assert.deepEqual(events.slice(2), [
    `grouped ${clearId}`,
    `sent to ${clearId}`,
    `grouped ${newId}`,
    `sent to ${newId}`,
  ]);
  // The record decides, also after another command renewed the markers.
  oweInstructions(join(root, ".workspace-kit"), newId, { items: [], lost: [] });
  failGrouping = true;
  await assert.rejects(runRebind(ports, request), /grouping failed/);
  failGrouping = false;
  assert.equal(
    events.at(-1),
    `sent to ${newId}`,
    "a failed grouping does not cost the instructions",
  );
  const list = normaliseCrewList(JSON.parse(fixture(root, ["crew", "list"]).stdout!));
  const settings = readWorkspaceSettings(root);
  assert.equal(plan(list, { names: ["kit"], settings }, [pane], [frontend])[0]?.state, "live");
  pane.title = title(clearId, "unrelated name");
  assert.equal(plan(list, { names: ["kit"], settings }, [pane], [frontend])[0]?.state, "blocked");
  assert.equal(await runRebind(ports, request), 1);
  assert.equal(short, "");
  assert.equal(transitions, 2);
  assert.match(output.at(-1)!, /unverified/);
  // Another session of the crew shows its conversation in the same directory.
  Object.assign(pane, { title: title(otherId) });
  assert.equal(await runRebind(ports, request), 1);
  assert.equal(transitions, 2);
  Object.assign(pane, { title: title(newId, "kit") });
  assert.equal(await runRebind(ports, request), 0);
  assert.equal(short, newId.slice(-12));
  installCodexPaneHook(
    (args) => {
      if (args[0] === "set-hook") {
        hook = args.at(-1)!;
      }
      return "";
    },
    "%7",
    root,
  );
  failCheck = true;
  await assert.rejects(runRebind(ports, request), /fixture check failed/);
  assert.equal(short, "");
  failCheck = false;
  assert.equal(await runRebind(ports, request), 0);
  state.crews.splice(0);
  assert.equal(await runRebind(ports, request), 0);
  assert.equal(short, "");
  // An unrelated pane without the exact installed hook is outside the mutation scope.
  hook = "other";
  short = "unrelated";
  assert.equal(await runRebind(ports, request), 0);
  assert.equal(short, "unrelated");
});
