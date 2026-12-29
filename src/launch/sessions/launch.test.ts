import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { test, type TestContext, vi } from "vitest";

import type { Harness } from "../../registry/schema.ts";
import { role } from "../testing/coordinationKit.ts";
import { installKit } from "../testing/installedKit.ts";
import { id, workspace } from "../testing/workspace.ts";
import type { Session } from "../types.ts";
import { hookCommand, kitCommand, laterCli } from "../workspace.ts";
import { connectorConfig, launchSession } from "./launch.ts";

const HOOK = { cli: "/fixture/cli.js", root: "/fixture" };

/** The layout of a workspace that holds nothing yet. */
function emptyWorkspace(test: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "launch-session-")));
  test.onTestFinished(() => rmSync(root, { recursive: true }));
  const coordinationDir = join(root, ".coordination-kit");
  return { root, coordinationDir, stateDir: join(root, ".coordination-kit/launch") };
}

/**
 * The role ada/tech with a Codex and a Claude session in one working directory, and ops without
 * any.
 */
const roles = (root: string) => [
  role(
    "ada/tech",
    { cwd: join(root, "ada") },
    { conversation: id(1) },
    { harness: "claude", conversation: id(2) },
  ),
  role("ops", { cwd: root }),
];

const session = (): Session => ({
  name: "ada",
  title: "ada",
  address: "ada",
  lead: true,
  harness: "codex",
  mode: "auto",
  state: "missing",
  conversation: id(1),
  cwd: "/repo",
  tmuxSession: "codex-fixture",
  marker: "fixture-marker",
});

test("only Claude sessions get a connector, which needs a CLI that exists", (t) => {
  const layout = emptyWorkspace(t);
  const session = { harness: "claude" as Harness, conversation: "registered-conversation" };
  const codex = { ...session, harness: "codex" as Harness };
  assert.equal(connectorConfig(layout, {}, true, codex), codex);
  assert.throws(
    () => connectorConfig(layout, {}, true, session),
    /the CLI that would run is missing/,
  );
});

test("the connector is that of the installed kit for the workspace root", (t) => {
  const layout = emptyWorkspace(t);
  const cli = installKit(layout.root);
  const session = { harness: "claude" as Harness, conversation: "registered-conversation" };
  const server = "coordination-kit";
  const ready = connectorConfig(layout, {}, true, session);
  assert.deepEqual(JSON.parse(readFileSync(String(ready.channelConfig), "utf8")), {
    mcpServers: {
      [server]: {
        command: process.execPath,
        args: [join(dirname(cli), "connect.js"), layout.root],
      },
    },
  });
  assert.deepEqual(connectorConfig(layout, {}, false, session), ready);
  // A launch replaces the configuration of an earlier release, and a report leaves it.
  const path = String(ready.channelConfig);
  const direct = readFileSync(path, "utf8");
  const moving = { ...session, launchCwd: layout.root };
  connectorConfig(layout, {}, false, moving);
  assert.equal(readFileSync(path, "utf8"), direct);
  connectorConfig(layout, {}, true, moving);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
    mcpServers: {
      [server]: {
        command: process.execPath,
        args: [
          join(dirname(cli), "connect.js"),
          layout.root,
          "--hold-in",
          layout.root,
          "--hold-in",
          join(layout.root, ".coordination-kit/launch/group"),
        ],
      },
    },
  });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  connectorConfig(layout, {}, true, session);
  assert.equal(readFileSync(path, "utf8"), direct);
  rmSync(path);
  mkdirSync(path);
  assert.throws(() => connectorConfig(layout, {}, true, session), /not an owned file/);
});

test("without an installed copy the connector is that of the CLI that runs now", (t) => {
  const layout = emptyWorkspace(t);
  const entry = join(layout.root, "cli.js");
  writeFileSync(entry, "");
  const session = { harness: "claude" as Harness, conversation: "registered-conversation" };
  const { channelConfig } = connectorConfig(layout, { entry }, true, session);
  assert.equal(
    JSON.parse(readFileSync(String(channelConfig), "utf8")).mcpServers["coordination-kit"].args[0],
    join(layout.root, "connect.js"),
  );
});

test("a workspace that uses the user's command names it, and a process its file on the search path", (t) => {
  const { root, ...layout } = emptyWorkspace(t);
  // The copy in the workspace is not used.
  installKit(root);
  const cli = installKit(join(root, "global"));
  const command = join(root, "coordination-kit");
  symlinkSync(cli, command);
  writeFileSync(join(root, "coordination-kit.json"), '{"kit":"path"}');
  vi.stubEnv("PATH", root);
  t.onTestFinished(() => void vi.unstubAllEnvs());
  const ports = { entry: "/older/dist/cli.js" };
  assert.equal(
    kitCommand(root, ports, "msg list"),
    `coordination-kit --workspace ${root} msg list`,
  );
  assert.equal(laterCli(root, ports), command);
  assert.equal(
    hookCommand(root, ports, "msg list"),
    `node ${command} --workspace ${root} msg list`,
  );
  const session = { harness: "claude" as Harness, conversation: "registered-conversation" };
  const { channelConfig } = connectorConfig({ root, ...layout }, ports, true, session);
  assert.equal(
    JSON.parse(readFileSync(String(channelConfig), "utf8")).mcpServers["coordination-kit"].args[0],
    join(dirname(cli), "connect.js"),
  );
});

test("the connector configuration never follows a link", (t) => {
  const { root } = workspace(t, roles);
  const stateDir = join(root, ".coordination-kit/launch");
  mkdirSync(join(stateDir, "session-frontends"), { recursive: true });
  const original = join(root, "original.json");
  writeFileSync(original, "private fixture");
  symlinkSync(original, join(stateDir, `session-frontends/${id(2)}.mcp.json`));
  assert.throws(
    () => connectorConfig({ root, stateDir }, {}, true, { harness: "claude", conversation: id(2) }),
    /not an owned file/,
  );
  assert.equal(readFileSync(original, "utf8"), "private fixture");
});

test("a new window takes its alphabetical place and existing windows stay put", () => {
  const launchInto = (windows: string) => {
    const calls: string[][] = [];
    launchSession(
      { ...session(), title: "coordinator" },
      "/managed/socket",
      (args) => {
        calls.push(args);
        if (args[0] === "list-sessions") {
          return "codex-fixture";
        }
        if (args[0] === "list-windows") {
          assert.deepEqual(args.slice(1, 3), ["-t", "codex-fixture"]);
          return windows;
        }
        return args[0] === "new-window" ? "%9" : "";
      },
      HOOK,
    );
    const created = calls.find((args) => args[0] === "new-window") as string[];
    assert.equal(
      calls.some((args) => ["swap-window", "move-window", "respawn-pane"].includes(args[0] ?? "")),
      false,
    );
    return created.slice(created.indexOf("-F") + 2, created.indexOf("-n"));
  };
  // Before the first window, in index order, whose name sorts after it.
  assert.deepEqual(launchInto("@1 archie\n@4 my window\n@2 bravo\n"), ["-b", "-t", "@4"]);
  assert.deepEqual(launchInto("@1 delta\n@2 zulu"), ["-b", "-t", "@1"]);
  // After the last window when every name sorts before it.
  assert.deepEqual(launchInto("@1 coordinator\n@3 a window"), ["-a", "-t", "@3"]);
  assert.deepEqual(launchInto(""), ["-t", "codex-fixture:"]);
});

test("a window in another tmux session moves to the workspace's own before a launch", () => {
  const launch = (state: "dead" | "live", existing: string) => {
    const calls: string[][] = [];
    const result = launchSession(
      {
        ...session(),
        state,
        title: "ada",
        pane: "%1",
        tmuxSession: "codex",
        moveTo: "codex-fixture",
      },
      "/managed/socket",
      (args) => {
        calls.push(args);
        const [name = ""] = args;
        return (
          { "list-sessions": existing, "list-windows": "@4 bea", "new-session": "@7" }[name] ?? ""
        );
      },
      HOOK,
    );
    assert.equal(result.tmuxSession, "codex-fixture");
    return calls
      .filter(([name]) => /^(?:move|kill|new|respawn)-/.test(name!))
      .map((args) => args.slice(0, 7));
  };
  const moved = ["move-window", "-d", "-s", "%1", "-b", "-t", "@4"];
  assert.deepEqual(launch("live", "codex\ncodex-fixture"), [moved]);
  const [first, second] = launch("dead", "codex\ncodex-fixture");
  assert.deepEqual(first, moved);
  assert.deepEqual(second!.slice(0, 3), ["respawn-pane", "-t", "%1"]);
  assert.deepEqual(launch("live", "codex"), [
    ["new-session", "-d", "-P", "-F", "#{window_id}", "-s", "codex-fixture"],
    ["move-window", "-d", "-s", "%1", "-a", "-t", "@7"],
    ["kill-window", "-t", "@7"],
  ]);
});

test("a dead pane is respawned in its directory and stays after exit, never killed or typed in", () => {
  const calls: any[] = [];
  const current: Session = {
    ...session(),
    state: "dead",
    pane: "%1",
    cwd: "/repo/it's here",
  };
  launchSession(
    current,
    "/managed/socket",
    (args) => {
      calls.push(args);
      return "";
    },
    HOOK,
  );
  assert.deepEqual(calls[0].slice(0, 5), ["respawn-pane", "-t", "%1", "-c", current.cwd]);
  assert.match(calls[0][5], /CODEX_CONTROL_SOCKET=/);
  assert.match(
    calls[0][5],
    /^tmux set-option -p -t "\$TMUX_PANE" remain-on-exit on && tmux set-option .* && exec /,
  );
  assert.equal(
    calls.some((args) => args[0] === "kill-pane" || args[0] === "send-keys"),
    false,
  );
});
