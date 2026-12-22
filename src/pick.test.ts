import assert from "node:assert/strict";
import { realpathSync } from "node:fs";

import { test } from "vitest";

import { runPick } from "./pick.ts";
import { parseCommand } from "./testing/command.ts";
import { coordinationKit, crew } from "./testing/coordination-kit.ts";
import type { Pane, Ports } from "./types.ts";

const root = realpathSync(".");
const conversation = "12345678-1234-1234-1234-123456789abc";

function fixture() {
  const ck = coordinationKit({
    revision: 7,
    crews: [
      crew("hub", { cwd: root }),
      crew(
        "utility",
        { cwd: "/utility", codexNativeCwd: root },
        { harness: "claude", conversation },
        { harness: "claude", conversation: "22222222-1234-1234-1234-123456789abc" },
      ),
      crew("game/art", { cwd: "/game" }),
      crew(
        "game/tech",
        { cwd: "/game" },
        { harness: "mistral", conversation: "11223344-1234-1234-1234-123456789abc" },
      ),
    ],
  });
  const pane: Pane = {
    pane: "%1",
    tmuxSession: "claude-test",
    window: "utility",
    frontends: [{ harness: "claude", conversation, cwd: "/utility", pid: 123 }],
  };
  const output: string[] = [];
  const switches: string[][] = [];
  const ports: Ports = {
    env: { COORDINATION_KIT_ROOT: root, TMUX: "socket,1,0", TMUX_PANE: "%99" },
    ck,
    readWorkspaceSettings: () => ({
      tmuxSessionSuffix: "test",
      claude: { mode: "auto", remoteControl: false },
      codex: { mode: "auto" },
      mistral: { mode: "auto" },
      pi: { mode: "bypass" },
      "pi-roam": { mode: "bypass", server: "default" },
      stopTimeoutSeconds: 60,
      deliveryManaged: false,
      deliveryNotify: [],
    }),
    output: (line) => output.push(line),
    processes: () => pane.frontends,
    panes: () => [pane],
    tmux: (args) => {
      if (args[0] === "list-clients") {
        return "/dev/pts/2 | %99";
      }
      assert.equal(args[0], "switch-client");
      switches.push(args);
      return "";
    },
  };
  return { ck, pane, output, ports, switches };
}

test("shows one shared list for all harnesses and switches only to the verified pane", async () => {
  const { ck, output, ports, switches } = fixture();
  assert.equal(await runPick(ports, parseCommand(["pick"]), () => Promise.resolve("1")), 0);
  assert.deepEqual(output, [
    "game",
    "     game-tech (mistral) [dormant]",
    "hub",
    "  1  utility (claude)",
    "     utility-2 (claude) [dormant]",
  ]);
  assert.deepEqual(switches, [["switch-client", "-c", "/dev/pts/2", "-t", "%1"]]);
  assert.deepEqual(
    ck.calls.map(({ args }) => args),
    [
      ["crew", "list"],
      ["crew", "list"],
    ],
  );
});

test("filtering one session preserves its app grouping", async () => {
  const { output, ports, switches } = fixture();
  const unusedChoice = () => Promise.reject(new Error("cannot select a dormant session"));
  assert.equal(await runPick(ports, parseCommand(["pick", "game-tech"]), unusedChoice), 0);
  assert.deepEqual(output, [
    "game",
    "     game-tech (mistral) [dormant]",
    "No verified live panes",
  ]);
  assert.deepEqual(switches, []);
});

test("refuses a stale selection after the frontend or the session changes", async () => {
  await Promise.all(
    (["process", "conversation"] as const).map(async (change) => {
      const { ck, pane, ports, switches } = fixture();
      await assert.rejects(
        runPick(ports, parseCommand(["pick"]), () => {
          if (change === "process") {
            pane.frontends[0]!.pid = 124;
          } else {
            ck.state.crews[1]!.sessions[0]!.conversation = "33333333-1234-1234-1234-123456789abc";
          }
          return Promise.resolve("1");
        }),
        /changed/,
      );
      assert.deepEqual(switches, []);
    }),
  );
});

test("does not switch an ambiguous tmux client or inject an answer as a command", async () => {
  const { ports, switches } = fixture();
  await assert.rejects(
    runPick(ports, parseCommand(["pick"]), () => Promise.resolve("1; kill-server")),
    /Select a listed number/,
  );
  await assert.rejects(
    runPick(
      { ...ports, tmux: () => "/dev/pts/2 | %99\n/dev/pts/3 | %99" },
      parseCommand(["pick"]),
      () => Promise.resolve("1"),
    ),
    /exactly one tmux client/,
  );
  assert.deepEqual(switches, []);
});
