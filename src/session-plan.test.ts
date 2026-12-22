import assert from "node:assert/strict";

import { test } from "vitest";

import { normaliseCrewList } from "./coordination-cli.ts";
import {
  CODEX_TITLE_CONFIG,
  identity,
  launchArgs,
  marker,
  modeMatches,
  plan,
} from "./session-plan.ts";
import { launchSession, markPane } from "./sessions.ts";
import { coordinationKit, crew, type FixtureCrew } from "./testing/coordination-kit.ts";
import { id } from "./testing/workspace.ts";
import type { Harness, Pane, ProcessInfo, Session, SessionSettings } from "./types.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

const root = "/fixture";
const socket = "/tmp/control.sock";
const cwd = "/fixture/ada";
// Resolved settings, as readWorkspaceSettings returns them for a root named "workspace".
const workspaceDefaults: SessionSettings & { stopTimeoutSeconds: number } = {
  tmuxSessionSuffix: "workspace",
  claude: { mode: "auto", remoteControl: false },
  codex: { mode: "auto" },
  mistral: { mode: "auto" },
  pi: { mode: "bypass" },
  "pi-roam": { mode: "bypass", server: "default" },
  stopTimeoutSeconds: 60,
};
const read = (...crews: FixtureCrew[]) =>
  normaliseCrewList(
    JSON.parse(
      coordinationKit({ revision: 3, codexControlSocket: socket, crews })(root, ["crew", "list"])
        .stdout!,
    ),
  );
/** Two Claude sessions and one Codex session of the crew ada/tech, which share one checkout. */
const shared = () =>
  crew(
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

test("two Claude sessions and a Codex session of one checkout are each their own session", () => {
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
  // A frontend that the user started in the checkout for another conversation is no session.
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
    ["an idle shell without markers", { shell: true, conversation: "" }, false, "blocked"],
    ["a dead pane", { dead: true }, false, "dead"],
    // A crash can end the frontend before Workspace Kit marks its pane.
    ["a dead pane without markers", { dead: true, name: "", conversation: "" }, false, "dead"],
    ["a dead pane that the user moved", { dead: true, window: "x" }, false, "dead"],
    [
      "a dead pane of another window",
      { dead: true, window: "x", conversation: id(9) },
      false,
      "blocked",
    ],
    [
      "another tmux session",
      { tmuxSession: "claude-other", conversation: id(9), frontends: [] },
      false,
      "missing",
    ],
  ] as [string, Partial<Pane>, boolean, string][]) {
    assert.equal(select(change, running).state, state, name);
  }
  const twice = observe([
    { pane, process },
    { pane: { ...pane, pane: "%2" }, process: { ...process } },
  ]);
  assert.match(String(twice[0]!.reason), /Multiple candidate panes or frontend processes/);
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
  assert.equal(launchSession(live, socket, tmux, root).action, "markers-repaired");
  assert.deepEqual(
    calls.find((args) => args.includes("@session-conversation")),
    ["set-option", "-p", "-t", "%1", "@session-conversation", id(5)],
  );

  // A shell left with the cleared ID's markers relaunches on the current ID.
  const shell = { pane: { ...pane, frontends: [], shell: true }, process: {} };
  const dead = observe([shell], list)[0]!;
  assert.equal(dead.state, "dead");
  calls.length = 0;
  launchSession(dead, socket, tmux, root);
  assert.equal(calls[0]![0], "respawn-pane");
  assert.match(calls[0]!.at(-1)!, new RegExp(`'--resume' '${id(5)}'`));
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
  assert.throws(() => observe([], read(shared()), ["former"]), /Unknown session former/);
});

test("reads schema 6 settings with defaults for every key but the schema", () => {
  const settings = (metadata: unknown) =>
    readWorkspaceSettings("/workspace", () => JSON.stringify(metadata));
  const notify = ["games-workspace"];
  assert.deepEqual(settings({ schema: 6, delivery: { managed: true, notify } }), {
    ...workspaceDefaults,
    deliveryManaged: true,
    deliveryNotify: notify,
  });
  const defaults = settings({ schema: 6 });
  assert.equal(defaults.stopTimeoutSeconds, 60);
  assert.equal(defaults.deliveryManaged, false);
  assert.deepEqual(defaults.deliveryNotify, []);
  assert.deepEqual(settings({ schema: 6, harnesses: {}, delivery: {} }), defaults);
  assert.deepEqual(
    settings({ schema: 6, harnesses: { claude: {}, codex: {} }, delivery: {} }),
    defaults,
  );
  assert.deepEqual(
    settings({
      schema: 6,
      tmuxSessionSuffix: "games",
      stopTimeoutSeconds: 0,
      harnesses: { claude: { mode: "bypass", remoteControl: true }, codex: { mode: "bypass" } },
    }),
    {
      tmuxSessionSuffix: "games",
      claude: { mode: "bypass", remoteControl: true },
      codex: { mode: "bypass" },
      mistral: { mode: "auto" },
      pi: { mode: "bypass" },
      "pi-roam": { mode: "bypass", server: "default" },
      stopTimeoutSeconds: 0,
      deliveryManaged: false,
      deliveryNotify: [],
    },
  );
});

test("rejects other schemas, unknown keys and invalid values", () => {
  const settings = (metadata: unknown) =>
    readWorkspaceSettings("/workspace", () => JSON.stringify(metadata));
  for (const other of [{}, { schema: 4 }, { schema: 5 }, { schema: 7 }]) {
    assert.throws(() => settings(other), /schema must be 6/);
  }
  assert.throws(
    () => readWorkspaceSettings("/workspace", () => "{"),
    /\/workspace\/workspace-kit\.json: invalid JSON: /,
  );
  for (const key of ["tmux", "claude", "codex", "namespace"]) {
    assert.throws(() => settings({ schema: 6, [key]: {} }), new RegExp(`unknown settings ${key}`));
  }
  assert.throws(
    () => settings({ schema: 6, tmuxSessionSuffix: "games", namespace: "games" }),
    /unknown settings namespace/,
  );
  assert.throws(
    () => settings({ schema: 6, delivery: { startup: "coordinator" } }),
    /only managed/,
  );
  assert.throws(() => settings({ schema: 6, delivery: null }), /delivery must contain/);
  assert.throws(
    () => settings({ schema: 6, delivery: { managed: "coordinator" } }),
    /delivery\.managed must be true or false/,
  );
  assert.throws(
    () => settings({ schema: 6, delivery: { notify: ["a", "a"] } }),
    /delivery\.notify must be a list of distinct addresses/,
  );
  for (const stopTimeoutSeconds of [-1, 1.5, 3601, "60", null]) {
    assert.throws(() => settings({ schema: 6, stopTimeoutSeconds }), /stopTimeoutSeconds must be/);
  }
  const harnesses = (value: unknown) => settings({ schema: 6, harnesses: value });
  for (const value of [null, { gemini: {} }]) {
    assert.throws(
      () => harnesses(value),
      /harnesses must contain only claude, codex, mistral and pi-roam$/,
    );
  }
  for (const claude of [null, { model: "opus" }]) {
    assert.throws(
      () => harnesses({ claude }),
      /harnesses\.claude must contain only mode and remoteControl$/,
    );
  }
  assert.throws(
    () => harnesses({ claude: { remoteControl: "yes" } }),
    /harnesses\.claude\.remoteControl must be true or false/,
  );
  for (const mistral of [null, { remoteControl: true }]) {
    assert.throws(() => harnesses({ mistral }), /harnesses\.mistral must contain only mode$/);
  }
  for (const codex of [null, { remoteControl: true }]) {
    assert.throws(() => harnesses({ codex }), /harnesses\.codex must contain only mode$/);
  }
  for (const harness of ["claude", "codex", "mistral"]) {
    for (const mode of ["full-auto", null]) {
      assert.throws(
        () => harnesses({ [harness]: { mode } }),
        new RegExp(`harnesses\\.${harness}\\.mode must be bypass or auto`),
      );
    }
  }
});

test("settings apply the tmux name rule to the tmux session suffix", () => {
  const settings = (root: string, tmuxSessionSuffix?: unknown) =>
    readWorkspaceSettings(root, () => JSON.stringify({ schema: 6, tmuxSessionSuffix }))
      .tmuxSessionSuffix;
  for (const tmuxSessionSuffix of ["my.app", "games: ada", 4]) {
    assert.throws(
      () => settings("/workspace", tmuxSessionSuffix),
      /invalid tmuxSessionSuffix: use letters, digits, hyphens or underscores/,
    );
  }
  assert.equal(settings("/srv/my.app"), "my-app");
  assert.equal(settings("/srv/.app"), "workspace");
});
test("launches each harness in its mode, with explicit Claude features", () => {
  const session = { name: "ada-tech", conversation: id(1), cwd, mode: "auto" as const };
  const codex = (mode: string[]) => [
    "codex",
    "-c",
    CODEX_TITLE_CONFIG,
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

test("identity reads the launch mode from the frontend command line", () => {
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
  const settings = { ...workspaceDefaults, codex: { mode: "bypass" as const } };
  assert.equal(modeMatches(settings, { harness: "claude", requestedMode: "auto" }), true);
  assert.equal(modeMatches(settings, { harness: "codex", requestedMode: "auto" }), false);
  assert.equal(modeMatches(settings, { harness: "codex", requestedMode: null }), false);
});

test("Remote Control is a setting of Claude sessions only", () => {
  const settings = readWorkspaceSettings(root, () =>
    JSON.stringify({ schema: 6, harnesses: { claude: { remoteControl: true } } }),
  );
  const [claude, , codex] = plan(read(shared()), { names: NAMES, settings }, [], []);
  assert.equal(claude!.remoteControl, true);
  assert.equal(Object.hasOwn(codex!, "remoteControl"), false);
});

test("Vibe launch uses its native ID and supported approval mode without Remote Control", () => {
  const target = {
    name: "ops",
    harness: "mistral" as const,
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
    harness: "mistral",
    conversation: id(1),
    remoteRequested: false,
    mode: "auto",
  });
  assert.equal(
    identity(socket, ["vibe-rs", "--resume", id(1), "--approval-policy", "auto-approve"])?.mode,
    "bypass",
  );
});

test("Vibe argv is a candidate until exact native pane, process start and cwd are corroborated", () => {
  const proof = { conversation: id(1), cwd, pid: 42, startTime: "420" };
  const { pane, process } = run("ada", "mistral", id(1), 42);
  const observeVibe = (frontend: unknown, runs = [{ pane, process }]) =>
    observe(
      runs,
      read(crew("ada", { cwd }, { harness: "mistral", conversation: id(1), frontend })),
      ["ada"],
    )[0]?.state;
  assert.equal(observeVibe(null), "blocked");
  assert.equal(observeVibe(proof), "live");
  process.conversation = id(2); // stale argv after /clear
  assert.equal(observeVibe(proof), "live");
  assert.equal(observeVibe({ ...proof, startTime: "421" }), "blocked");
  assert.equal(observeVibe({ ...proof, cwd: "/other" }), "blocked");
  const dead: Pane = {
    ...pane,
    conversation: id(2),
    marker: marker("ada", "mistral", id(2)),
    dead: true,
    frontends: [],
  };
  const elsewhere = { ...pane, pane: "%9", tmuxSession: "unrelated", window: "x", name: "" };
  // The earlier conversation still runs in another pane.
  assert.equal(
    observeVibe(null, [
      { pane: dead, process },
      { pane: elsewhere, process },
    ]),
    "blocked",
  );
  assert.equal(observeVibe(null, [{ pane: dead, process: {} }]), "dead");
});

test("a Pi session is identified only by the proof of its process", () => {
  const target = { name: "ada", harness: "pi" as const, mode: "bypass" as const, cwd };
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
  const observePi = (frontend: unknown, runs = [{ pane, process }]) =>
    observe(runs, read(crew("ada", { cwd }, { harness: "pi", conversation: id(1), frontend })), [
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
  // The proven process outside its pane is not started a second time.
  const elsewhere = { ...pane, pane: "%9", tmuxSession: "unrelated", window: "x", name: "" };
  assert.equal(observePi(proof, [{ pane: elsewhere, process }]).state, "blocked");
});
