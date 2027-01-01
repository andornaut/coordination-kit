import assert from "node:assert/strict";

import { test } from "vitest";

import type { Harness } from "../../registry/schema.ts";
import type { FrontendProof } from "../coordination.ts";
import { coordinationKit, type FixtureRole, role } from "../testing/coordinationKit.ts";
import { id } from "../testing/workspace.ts";
import type { Pane, ProcessInfo, Session, SessionSettings } from "../types.ts";
import { launchSession, markPane } from "./launch.ts";
import {
  CODEX_TITLE_CONFIG,
  identity,
  launchArgs,
  marker,
  plan,
  unappliedSetting,
} from "./plan.ts";

const root = "/fixture";
const socket = "/tmp/control.sock";
const cwd = "/fixture/ada";
const HOOK = { cli: "/fixture/cli.js", root };
// Resolved settings, as workspaceSettings returns them for a root named "workspace".
const workspaceDefaults: SessionSettings = {
  tmuxSessionSuffix: "workspace",
  mode: "auto",
  sources: { mode: null, remoteControl: null },
  claude: { remoteControl: false },
  codex: {},
  grok: {},
  pi: {},
  "pi-roam": { server: "default" },
  vibe: {},
};
const read = (...roles: FixtureRole[]) =>
  coordinationKit({ revision: 3, root, codexControlSocket: socket, roles }).sessionList();
/**
 * Two Claude sessions and one Codex session of the role ada/tech, which share one working
 * directory.
 */
const shared = () =>
  role(
    "ada/tech",
    { cwd },
    { harness: "claude", conversation: id(1) },
    { harness: "claude", conversation: id(2) },
    { harness: "codex", conversation: id(3) },
  );
const codexTitle = (conversation: string, name: string) =>
  `${name} | ${conversation.slice(0, 29)}...`;

/** A frontend of CONVERSATION and its pane %PID, which holds it, in the window NAME. */
function run(
  name: string,
  harness: Harness,
  conversation: string,
  pid: number,
): { process: ProcessInfo; pane: Pane } {
  const process: ProcessInfo = {
    pid,
    startTime: String(pid * 10),
    harness,
    conversation,
    cwd,
    mode: "auto",
    remoteRequested: true,
    ...(harness === "codex" ? { threadTitleConfigured: true as const } : {}),
  };
  const pane: Pane = {
    pane: `%${pid}`,
    tmuxSession: `${harness}-workspace`,
    window: name,
    name,
    harness,
    conversation,
    marker: marker(name, harness, conversation),
    title: codexTitle(conversation, name),
    frontends: [process],
  };
  return { process, pane };
}

const NAMES = ["ada-tech", "ada-tech-2", "ada-tech-3"];
const observe = (
  runs: { process: ProcessInfo; pane?: Pane }[],
  list = read(shared()),
  names = NAMES,
) =>
  plan(
    list,
    { names, settings: workspaceDefaults },
    runs.flatMap(({ pane }) => (pane ? [pane] : [])),
    runs.map(({ process }) => process),
  );
const states = (sessions: Session[]) => sessions.map(({ pane, state }) => [state, pane]);

test("two Claude sessions and a Codex session of one working directory are each their own session", () => {
  const first = run("ada-tech", "claude", id(1), 1);
  const second = run("ada-tech-2", "claude", id(2), 2);
  const codex = run("ada-tech-3", "codex", id(3), 3);
  const sessions = observe([first, second, codex]);
  assert.deepEqual(states(sessions), [
    ["live", "%1"],
    ["live", "%2"],
    ["live", "%3"],
  ]);
  assert.deepEqual(
    sessions.map(({ frontendPid, lead, tmuxSession }) => [tmuxSession, lead, frontendPid]),
    [
      ["claude-workspace", true, 1],
      ["claude-workspace", false, 2],
      ["codex-workspace", false, 3],
    ],
  );
  // One that does not run is missing, whatever runs beside it.
  assert.deepEqual(states(observe([second, codex])), [
    ["missing", undefined],
    ["live", "%2"],
    ["live", "%3"],
  ]);
  // A frontend that the user started in the working directory for another conversation is no
  // session.
  const other = run("notes", "claude", id(9), 9);
  assert.deepEqual(states(observe([first, other])).slice(0, 2), [
    ["live", "%1"],
    ["missing", undefined],
  ]);
  // A frontend outside tmux blocks only the session whose conversation it runs.
  assert.deepEqual(states(observe([first, { process: second.process }, codex])), [
    ["live", "%1"],
    ["blocked", undefined],
    ["live", "%3"],
  ]);
});

test("an unreadable frontend blocks only a session that it could be", () => {
  const first = run("ada-tech", "claude", id(1), 1);
  const unreadable = {
    process: { pid: 9, harness: "claude", cwd, unreadable: "command line" },
  };
  const sessions = observe([first, unreadable]);
  assert.deepEqual(states(sessions), [
    ["live", "%1"],
    ["blocked", undefined],
    ["missing", undefined],
  ]);
  assert.match(String(sessions[1]!.reason), /Cannot read command line .* PID 9/);
  const elsewhere = { process: { ...unreadable.process, cwd: "/other" } };
  assert.equal(observe([first, elsewhere])[1]?.state, "missing");
});

test("a Codex title that shows another conversation is not the session's", () => {
  const codex = run("ada-tech-3", "codex", id(3), 3);
  codex.pane.title = codexTitle("20000000-0000-4000-8000-000000000001", "ada-tech-3");
  assert.equal(observe([codex])[2]?.state, "blocked");
  codex.pane.title = codexTitle(id(3), "renamed");
  assert.equal(observe([codex])[2]?.state, "live");
  // After a reset the command line keeps the earlier conversation, and the title shows the new one.
  const reset = shared();
  Object.assign(reset.sessions[2]!, { conversation: id(4), codexResetFrom: [id(3)] });
  codex.pane.title = codexTitle(id(4), "ada-tech-3");
  const found = observe([codex], read(reset))[2]!;
  assert.deepEqual([found.state, found.missingMarkers], ["live", true]);
});

test("a session's pane needs its exact conversation, not only its name or window", () => {
  const { pane, process } = run("ada-tech", "claude", id(1), 1);
  const select = (change: Partial<Pane>, running = true) =>
    observe([
      {
        pane: { ...pane, ...(running ? {} : { frontends: [] }), ...change },
        process: running ? process : { pid: 77 },
      },
    ])[0]!;
  assert.equal(select({}).state, "live");
  // A pane without markers is the session's by its frontend, and gets its markers.
  const unmarked = select({ name: "", harness: "", conversation: "", marker: "" });
  assert.deepEqual([unmarked.state, unmarked.missingMarkers], ["live", true]);
  for (const [name, change, running, state] of [
    ["markers of another session", { name: "ada-tech-2" }, true, "blocked"],
    ["another conversation", { conversation: id(9) }, true, "blocked"],
    ["another directory", { frontends: [{ ...process, cwd: "/other" }] }, true, "blocked"],
    ["an unknown child", { frontends: [] }, true, "blocked"],
    ["an idle shell", { shell: true }, false, "dead"],
    ["an idle shell without markers", { shell: true, conversation: "" }, false, "missing"],
    ["a dead pane", { dead: true }, false, "dead"],
    // It can be another workspace's or the user's, whatever its window is called.
    ["a dead pane without markers", { dead: true, name: "", conversation: "" }, false, "missing"],
    ["a dead pane of the same name", { dead: true, conversation: id(9) }, false, "missing"],
    ["a dead pane that the user moved", { dead: true, window: "x" }, false, "dead"],
    ["another tmux session", { tmuxSession: "claude" }, true, "live"],
  ] as [string, Partial<Pane>, boolean, string][]) {
    assert.equal(select(change, running).state, state, name);
  }
  const twice = observe([
    { pane, process },
    { pane: { ...pane, pane: "%2" }, process: { ...process } },
  ]);
  assert.match(String(twice[0]!.reason), /Several panes or processes can be the session/);
});

test("a Claude session on a cleared conversation is still the session", () => {
  const cleared = shared();
  Object.assign(cleared.sessions[0]!, { conversation: id(5), clearedFrom: [id(1)] });
  const list = read(cleared);
  const { pane, process } = run("ada-tech", "claude", id(1), 1);
  const calls: string[][] = [];
  const tmux = (args: string[]) => {
    calls.push(args);
    return "";
  };

  // A live frontend still resumed on the cleared ID is live; its markers move to the current ID.
  const live = observe([{ pane, process }], list)[0]!;
  assert.deepEqual([live.state, live.conversation, live.missingMarkers], ["live", id(5), true]);
  assert.equal(launchSession(live, socket, tmux, HOOK).action, "kept");
  assert.deepEqual(
    calls.find((args) => args.includes("@session-conversation")),
    ["set-option", "-p", "-t", "%1", "@session-conversation", id(5)],
  );

  // A shell left with the cleared ID's markers relaunches on the current ID.
  const shell = { pane: { ...pane, frontends: [], shell: true }, process: {} };
  const dead = observe([shell], list)[0]!;
  assert.equal(dead.state, "dead");
  calls.length = 0;
  launchSession(dead, socket, tmux, HOOK);
  assert.equal(calls[0]![0], "respawn-pane");
  assert.match(calls[0]!.at(-1)!, new RegExp(` --resume ${id(5)} `));
  assert.ok(!calls[0]!.at(-1)!.includes(id(1)));
});

test("markers name the session and its conversation", () => {
  const [session] = observe([run("ada-tech", "claude", id(1), 1)]);
  assert.equal(session!.marker, marker("ada-tech", "claude", id(1)));
  const calls: string[][] = [];
  markPane(session!, (args) => {
    calls.push(args);
    return "";
  });
  assert.deepEqual(
    calls.map((args) => args.slice(4)),
    [
      ["@session-name", "ada-tech"],
      ["@session-harness", "claude"],
      ["@session-conversation", id(1)],
      ["@session-marker", session!.marker],
    ],
  );
  assert.throws(() => observe([], read(shared()), ["former"]), /no session former/);
});

test("launches each harness in its mode, with explicit Claude features", () => {
  const session = {
    title: "ada-tech",
    address: "ada/tech",
    conversation: id(1),
    cwd,
    mode: "auto" as const,
  };
  const codex = (mode: string[]) => [
    "codex",
    "-c",
    CODEX_TITLE_CONFIG,
    "-c",
    "check_for_update_on_startup=false",
    "resume",
    ...mode,
    "--remote",
    `unix://${socket}`,
    "-C",
    cwd,
    id(1),
  ];
  assert.deepEqual(
    launchArgs({ ...session, harness: "codex" }, socket),
    codex(["--approve-for-me"]),
  );
  assert.deepEqual(
    launchArgs({ ...session, harness: "codex", mode: "bypass" }, socket),
    codex(["--dangerously-bypass-approvals-and-sandbox"]),
  );
  const claude = ["claude", "--resume", id(1), "--name", "ada-tech"];
  const defaults = [...claude, "--permission-mode", "auto"];
  assert.deepEqual(launchArgs({ ...session, harness: "claude" }, socket), defaults);
  assert.deepEqual(launchArgs({ ...session, harness: "claude", mode: "bypass" }, socket), [
    ...claude,
    "--dangerously-skip-permissions",
  ]);
  assert.equal(launchArgs({ ...session, harness: "claude", create: true }, "")[1], "--session-id");
  assert.deepEqual(
    launchArgs(
      {
        ...session,
        harness: "claude",
        remoteControl: true,
        channelConfig: "/fixture/channel.json",
      },
      socket,
    ),
    [
      ...defaults,
      "--remote-control",
      "ada-tech",
      "--mcp-config",
      "/fixture/channel.json",
      "--dangerously-load-development-channels",
      "server:coordination-kit",
    ],
  );
});

test("identity reads the permission mode from the frontend command line", () => {
  const id = "20000000-0000-4000-8000-000000000001";
  const mode = (argv: string[]) => identity(socket, argv)?.mode;
  const claude = ["claude", "--resume", id];
  assert.equal(mode([...claude, "--dangerously-skip-permissions"]), "bypass");
  assert.equal(mode([...claude, "--permission-mode", "bypassPermissions"]), "bypass");
  assert.equal(mode([...claude, "--permission-mode=auto"]), "auto");
  assert.equal(mode([...claude, "--permission-mode", "plan"]), null);
  assert.equal(mode(claude), null);
  const codex = ["codex", "-c", "model=x", "resume", "--remote", `unix://${socket}`, id];
  assert.equal(mode([...codex, "--dangerously-bypass-approvals-and-sandbox"]), "bypass");
  // The launch puts the mode option right after `resume`.
  const launched = identity(socket, [
    "codex",
    "-c",
    CODEX_TITLE_CONFIG,
    "-c",
    "check_for_update_on_startup=false",
    "resume",
    "--approve-for-me",
    ...codex.slice(4),
  ]);
  assert.deepEqual(launched, {
    harness: "codex",
    conversation: id,
    remoteRequested: true,
    mode: "auto",
    threadTitleConfigured: true,
  });
  assert.equal(mode(codex), null);
  assert.equal(
    mode([...codex, "--approve-for-me", "--dangerously-bypass-approvals-and-sandbox"]),
    null,
  );
  // One setting for every harness, but Pi and Pi Roam have no permission prompts.
  for (const [harness, matching] of [
    ["claude", "auto"],
    ["codex", "auto"],
    ["grok", "auto"],
    ["vibe", "auto"],
    ["pi", "bypass"],
    ["pi-roam", "bypass"],
  ] as const) {
    for (const requestedMode of ["auto", "bypass", null] as const) {
      assert.equal(
        unappliedSetting(workspaceDefaults, {
          address: "ada",
          harness,
          remoteRequested: true,
          requestedMode,
        }) === null,
        requestedMode === matching,
        `${harness} in ${requestedMode}`,
      );
    }
  }
});

test("Remote Control is a setting of Claude sessions only", () => {
  const settings = { ...workspaceDefaults, claude: { remoteControl: true } };
  const [claude, , codex] = plan(read(shared()), { names: NAMES, settings }, [], []);
  assert.equal(claude!.remoteControl, true);
  assert.equal(Object.hasOwn(codex!, "remoteControl"), false);
});

test("Vibe launch uses its native ID and supported approval mode without Remote Control", () => {
  const target = {
    name: "ops",
    title: "ops",
    address: "ops",
    harness: "vibe" as const,
    mode: "auto" as const,
    conversation: id(1),
    cwd: root,
  };
  const args = (option: string, policy: string) => [
    "vibe",
    option,
    id(1),
    "--approval-policy",
    policy,
    "--workdir",
    root,
  ];
  assert.deepEqual(launchArgs(target, socket), args("--resume", "smart-approve"));
  assert.deepEqual(
    launchArgs({ ...target, create: true, mode: "bypass" }, socket),
    args("--session-id", "auto-approve"),
  );
  assert.deepEqual(identity(socket, launchArgs(target, socket)), {
    harness: "vibe",
    conversation: id(1),
    remoteRequested: false,
    mode: "auto",
  });
  assert.equal(
    identity(socket, ["vibe-rs", "--resume", id(1), "--approval-policy", "auto-approve"])?.mode,
    "bypass",
  );
});

test("Grok gets a leader of its own, the rules, its mode, and no model or effort as an option", () => {
  const target = {
    name: "ops",
    title: "ops",
    address: "ops",
    harness: "grok" as const,
    mode: "auto" as const,
    conversation: id(1),
    cwd: root,
    effort: "high",
    leader: "/home/u/.grok/leader-kit-10000000-mk3x9a1b.sock",
    model: "grok-4",
    rules: "first",
  };
  const args = (option: string, mode: string) => [
    ...["grok", "--leader", "--leader-socket", target.leader, option, id(1)],
    ...["--permission-mode", mode, "--rules", "first"],
  ];
  assert.deepEqual(launchArgs(target, socket), args("--resume", "auto"));
  const fresh = { ...target, create: true, mode: "bypass" as const, trusted: true };
  assert.deepEqual(launchArgs(fresh, socket), [
    ...args("--session-id", "bypassPermissions"),
    "--trust",
  ]);
  const found = { harness: "grok", conversation: id(1), remoteRequested: false };
  assert.deepEqual(identity(socket, launchArgs(target, socket)), { ...found, mode: "auto" });
  assert.equal(identity(socket, launchArgs(fresh, socket))?.mode, "bypass");
  assert.equal(identity(socket, ["/opt/bin/grok", "agent", "leader"]), null);
  assert.throws(() => launchArgs({ ...target, leader: undefined as never }, socket), /leader/);
});

test("a Vibe session is identified by its command line, also with a conversation that it was cleared from", () => {
  const { pane, process } = run("ada", "vibe", id(1), 42);
  const vibe = { harness: "vibe" as const, conversation: id(1), clearedFrom: [id(2)] };
  const observeVibe = () =>
    observe([{ pane, process }], read(role("ada", { cwd }, vibe)), ["ada"])[0]?.state;
  assert.equal(observeVibe(), "live");
  process.conversation = id(2);
  assert.equal(observeVibe(), "live");
  process.cwd = "/other";
  assert.equal(observeVibe(), "blocked");
  Object.assign(process, { conversation: id(3), cwd });
  assert.equal(observeVibe(), "blocked");
});

test("a Pi session is identified only by the proof of its process", () => {
  const target = {
    name: "ada",
    title: "ada",
    address: "ada",
    harness: "pi" as const,
    mode: "bypass" as const,
    cwd,
  };
  assert.deepEqual(
    launchArgs({ ...target, conversation: id(1), extension: "/kit/pi.js" }, socket),
    ["pi", "--session-id", id(1), "--name", "ada", "--extension", "/kit/pi.js"],
  );
  assert.throws(() => launchArgs({ ...target, conversation: id(1) }, socket), /extension/);
  const proof = { conversation: id(1), cwd, pid: 42, startTime: "420" };
  const { pane, process } = run("ada", "pi", id(1), 42);
  // Pi blanks its command line.
  Object.assign(process, identity(socket, ["pi"]));
  assert.equal(process.conversation, undefined);
  const observePi = (frontend: FrontendProof | null, runs = [{ pane, process }]) =>
    observe(runs, read(role("ada", { cwd }, { harness: "pi", conversation: id(1), frontend })), [
      "ada",
    ])[0]!;
  assert.equal(observePi(proof).state, "live");
  for (const other of [
    null,
    { ...proof, startTime: "421" },
    { ...proof, cwd: "/other" },
    { ...proof, conversation: id(2) },
  ]) {
    assert.equal(observePi(other).state, "blocked");
  }
  // At the trust question nothing is proven, and stop still finds the frontend in its own pane.
  assert.equal(observePi(null).owner?.pid, 42);
  const unmarked = { ...pane, name: "", conversation: "", marker: "" };
  assert.equal(observePi(null, [{ pane: unmarked, process }]).owner, undefined);
  // A Pi that the user opened in a pane of their own and joined, as a Claude is that they resumed there.
  const own = { ...unmarked, pane: "%9", tmuxSession: "unrelated", window: "x", harness: "" };
  const joined = observePi(proof, [{ pane: own, process }]);
  assert.deepEqual(
    [joined.state, joined.pane, joined.tmuxSession, joined.missingMarkers],
    ["live", "%9", "unrelated", true],
  );
  assert.equal(observePi(null, [{ pane: own, process }]).state, "missing");
  // The pane of another session stays that one's, and a process in no pane has none.
  const foreign = { ...own, name: "bob", harness: "pi", conversation: id(2) };
  assert.equal(observePi(proof, [{ pane: foreign, process }]).state, "blocked");
  const moved = { ...process, cwd: "/other" };
  const elsewhere = observePi({ ...proof, cwd: "/other" }, [
    { pane: { ...own, frontends: [moved] }, process: moved },
  ]);
  assert.equal(elsewhere.state, "blocked");
  assert.match(
    elsewhere.reason!,
    /runs in \/other, not in .* \/fixture\/ada, .* start Pi in \/fixture\/ada and run session join ada there$/,
  );
});

test("a Codex pane that shows another conversation names the restart that returns to its own", () => {
  const codex = run("ada-tech-3", "codex", id(3), 3);
  codex.pane.title = codexTitle("20000000-0000-4000-8000-000000000001", "elsewhere");
  const [, , session] = observe([codex]);
  assert.equal(session!.state, "blocked");
  assert.match(session!.reason!, /another conversation/);
  assert.match(session!.reason!, /run session restart ada\/tech --harness codex\./);
});
