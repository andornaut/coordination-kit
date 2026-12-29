import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { expect, it, onTestFinished, vi } from "vitest";

import { EXIT_INVALID, EXIT_OK, EXIT_USAGE } from "../../core/cli/io.ts";
import { scratchDirectory } from "../../core/testFixtures.ts";
import { virtualClock } from "../../launch/testing/clock.ts";
import { fakePiRoam } from "../../launch/testing/piRoam.ts";
import { sessionsAt } from "../../registry/sessions.ts";
import { readRegistry } from "../../registry/store.ts";
import { ART, GAME, storeFixture, TECH } from "../../store/testStore.ts";
import { cliAt } from "../../testCli.ts";
import { sessionCommands } from "./sessions.ts";

const COORDINATOR = "game-coordinator";
const ADDRESS = `${GAME}/tech`;

/**
 * The fixture's roles, whose Pi Roam server, tmux and processes are simulated, with LAUNCH
 * settings.
 */
function setup(launch: object | null = {}) {
  const { base, layout, root } = storeFixture();
  const path = join(root, "coordination-kit.json");
  const config = JSON.parse(readFileSync(path, "utf8")) as object;
  writeFileSync(path, JSON.stringify({ ...config, ...(launch === null ? {} : { launch }) }));
  for (const project of Object.values(layout.config.projects)) {
    mkdirSync(resolve(root, project.path), { recursive: true });
  }
  const { piRoam, roam } = fakePiRoam();
  const tmux: string[][] = [];
  const { now, sleep } = virtualClock();
  const commands = sessionCommands({
    now,
    sleep,
    codexThreadGroup: () => Promise.resolve({ directory: root, idle: true }),
    panes: () => [],
    piRoam,
    piRoamStart: () => undefined,
    updateHarness: async () => undefined,
    processes: () => [],
    tmux: (args) => {
      tmux.push(args);
      return "";
    },
  });
  /** Run `name` as a command that a Claude session of the role runs. */
  const run = async (
    name: keyof typeof commands,
    args: string[],
    format: "json" | "text" = "json",
  ) => {
    let out = "";
    let err = "";
    const io = {
      cwd: base,
      entry: "/kit/dist/cli.js",
      env: { CLAUDE_CODE_SESSION_ID: TECH, HOME: base, PATH: process.env.PATH },
      err: (line: string) => (err += line),
      format,
      out: (line: string) => (out += line),
    };
    const code = await commands[name](io, root, args);
    return { code, err, json: format === "json" && out ? JSON.parse(out) : null, out };
  };
  const names = (address: string) =>
    sessionsAt(readRegistry(layout), address).map((session) => session.name);
  return { layout, names, roam, root, run, tmux };
}

it("starts a session that joins its role, and gets its instructions from the operator", async () => {
  const { layout, names, root, run } = setup();
  const { code, json } = await run("sessionStart", [COORDINATOR, "--harness", "pi-roam"]);
  expect(json.problems).toEqual([]);
  expect(code).toBe(EXIT_OK);
  expect(json.sessions).toMatchObject([
    {
      action: "created",
      address: COORDINATOR,
      harness: "pi-roam",
      startupMessage: { senderVerification: "declared", state: "sent" },
      state: "live",
    },
  ]);
  expect(names(COORDINATOR)).toEqual([COORDINATOR, `${COORDINATOR}-pi-roam`]);
  const { conversation } = readRegistry(layout).sessions.at(-1)!;
  expect(
    readFileSync(
      join(root, `.coordination-kit/launch/startup-instructions/${conversation}.md`),
      "utf8",
    ),
  ).toContain(`node /kit/dist/cli.js --workspace ${root} help`);
});

it("prints a report as text, with its problems on stderr", async () => {
  const { roam, run } = setup();
  roam.failure = "its socket does not answer";
  const { code, err, out } = await run(
    "sessionStart",
    [COORDINATOR, "--harness", "pi-roam"],
    "text",
  );
  expect(code).toBe(EXIT_INVALID);
  expect(out).toMatch(/\n$/u);
  expect(err).toMatch(/^error: .*\n$/u);
});

it("makes the sessions that it starts the leads with --lead", async () => {
  const { names, roam, run } = setup();
  await run("sessionStart", [`${GAME}/art`, "--harness", "pi-roam"]);
  const args = [ADDRESS, `${GAME}/art`, "--harness", "pi-roam", "--lead"];
  const { code, json } = await run("sessionStart", args);
  expect(json.problems).toEqual([]);
  expect(code).toBe(EXIT_OK);
  expect(json).toMatchObject({
    leads: [
      {
        address: ADDRESS,
        harness: "pi-roam",
        lead: "archie-tech-pi-roam",
        previous: "archie-tech",
        previousHarness: "claude",
      },
      { address: `${GAME}/art`, lead: "archie-art-pi-roam", previous: "archie-art" },
    ],
    sessions: [
      { action: "kept", name: "archie-art-pi-roam" },
      { action: "created", name: "archie-tech-pi-roam" },
    ],
  });
  expect(roam.sessions.size).toBe(2);
  expect(names(ADDRESS)).toEqual(["archie-tech-pi-roam", "archie-tech"]);
  expect((await run("sessionStart", args, "text")).out).toContain(
    `${ADDRESS} (pi-roam) already leads the role\n${GAME}/art (pi-roam) already leads the role\n`,
  );
});

it("makes the harness the lead of every role with --lead and no ADDRESS", async () => {
  const { layout, run } = setup();
  const { code, json } = await run("sessionStart", ["--harness", "pi-roam", "--lead"]);
  expect(json.problems).toEqual([]);
  expect(code).toBe(EXIT_OK);
  const addresses = Object.values(layout.config.projects).flatMap(({ roles }) => roles);
  expect(json.leads.map((change: { address: string }) => change.address)).toEqual(addresses);
  const registry = readRegistry(layout);
  const leads = addresses.map((address) => sessionsAt(registry, address)[0]?.harness);
  expect(new Set(leads)).toEqual(new Set(["pi-roam"]));
});

it("keeps the lead when the session does not start", async () => {
  const { names, roam, run } = setup();
  roam.failure = "its socket does not answer";
  const { code, json } = await run("sessionStart", [ADDRESS, "--harness", "pi-roam", "--lead"]);
  expect(code).toBe(EXIT_INVALID);
  expect(json.leads).toEqual([]);
  expect(json.problems.map((found: { code: string }) => found.code)).toContain("lead-not-changed");
  expect(names(ADDRESS)).toEqual(["archie-tech"]);
});

it("starts a missing session in a root without launch settings", async () => {
  const { names, run } = setup(null);
  expect((await run("sessionStart", [ADDRESS, "--harness", "pi-roam", "--lead"])).code).toBe(
    EXIT_OK,
  );
  expect(names(ADDRESS)).toEqual(["archie-tech-pi-roam", "archie-tech"]);
});

it.each([
  ["sessionStart", [ADDRESS, "--lead"], /--lead needs --harness/u],
  ["sessionStart", [ADDRESS, "--model", "opus"], /--model and --effort need --harness/u],
  ["sessionStart", ["--harness", "claude", "--effort", "huge"], /--effort must be low, medium/u],
  ["sessionStop", [], /ADDRESS, --harness or --all is required/u],
  ["sessionRestart", ["--now"], /is required/u],
  ["sessionRegroup", ["--all", ADDRESS], /--all cannot be combined/u],
  ["sessionInstruct", ["--all", "--harness", "claude"], /--all cannot be combined/u],
  ["sessionStart", ["--harness", "other"], /harness/u],
  ["sessionObserve", ["--pane", "7"], /--pane/u],
  ["sessionObserve", [], /--pane/u],
] as const)("%s refuses the arguments %j", async (name, args, reason) => {
  const { run, tmux } = setup();
  const { code, err } = await run(name, [...args]);
  expect(code).toBe(EXIT_USAGE);
  expect(err).toMatch(reason);
  expect(tmux).toEqual([]);
});

it("stops, regroups and instructs the sessions that it selects", async () => {
  const { layout, run } = setup();
  const stopped = await run("sessionStop", [`${GAME}/art`]);
  expect(stopped.json.problems).toEqual([]);
  expect(stopped).toMatchObject({
    code: EXIT_OK,
    json: { sessions: [{ action: "already-stopped", name: "archie-art" }] },
  });
  const regrouped = await run("sessionRegroup", [`${GAME}/art`, "--harness", "codex"]);
  expect(regrouped.json.sessions).toMatchObject([{ action: "unchanged", name: "archie-art" }]);
  const instructed = await run("sessionInstruct", ["--harness", "codex"]);
  expect(instructed.code).toBe(EXIT_INVALID);
  expect(instructed.json.sessions).toMatchObject([{ name: "archie-art" }]);
  expect(readRegistry(layout).sessions.some(({ conversation }) => conversation === ART)).toBe(true);
});

it("leaves a pane alone that shows no session of the root", async () => {
  const { root, run } = setup();
  mkdirSync(join(root, "node_modules/@andornaut/coordination-kit/dist"), { recursive: true });
  writeFileSync(join(root, "node_modules/@andornaut/coordination-kit/dist/cli.js"), "");
  writeFileSync(
    join(root, "node_modules/@andornaut/coordination-kit/package.json"),
    JSON.stringify({ name: "@andornaut/coordination-kit", version: "34.0.0" }),
  );
  const { code, json } = await run("sessionObserve", ["--pane", "%7"]);
  expect({ code, json }).toEqual({
    code: EXIT_OK,
    json: { pane: "%7", schema: 5, state: "unmanaged" },
  });

  // As the hook of the pane runs it, with a tmux that lists no pane.
  const bin = scratchDirectory("fake-tmux-");
  writeFileSync(join(bin, "tmux"), "#!/bin/sh\n", { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const env = { HOME: bin, PATH: process.env.PATH };
  const hooked = await cliAt(root, root, env)("session", "observe", "--pane", "%7");
  expect(hooked.json, hooked.err).toMatchObject({ pane: "%7", workspace: realpathSync(root) });
});
