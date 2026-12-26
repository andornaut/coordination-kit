import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { expect, it } from "vitest";

import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../../core/cli/io.ts";
import { fakePiRoam } from "../../launch/testing/piRoam.ts";
import { crewSessions } from "../../registry/crews.ts";
import { readRegistry } from "../../registry/store.ts";
import { ART, GAME, storeFixture, TECH } from "../../store/testStore.ts";
import { sessionCommands } from "./sessions.ts";

const COORDINATOR = "game-coordinator";
const CREW = `${GAME}/tech`;

/** The fixture's crews, whose Pi Roam server, tmux and processes are simulated, with LAUNCH settings. */
function setup(launch: object | null = { tmuxSessionSuffix: "fixture" }) {
  const { base, layout, root } = storeFixture();
  const path = join(root, "coordination-kit.json");
  const config = JSON.parse(readFileSync(path, "utf8")) as object;
  writeFileSync(path, JSON.stringify({ ...config, ...(launch === null ? {} : { launch }) }));
  for (const app of Object.values(layout.config.apps)) {
    mkdirSync(resolve(root, app.path), { recursive: true });
  }
  const { piRoam, roam } = fakePiRoam(root);
  const tmux: string[][] = [];
  const commands = sessionCommands({
    codexInterrupt: () => Promise.resolve(false),
    panes: () => [],
    piRoam,
    piRoamStart: () => undefined,
    processes: () => [],
    tmux: (args) => {
      tmux.push(args);
      return "";
    },
  });
  /** Run `name` as a command that a Claude session of the crew runs. */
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
  const names = (crew: string) =>
    crewSessions(readRegistry(layout), crew).map((session) => session.name);
  return { layout, names, roam, root, run, tmux };
}

it("starts a session that joins its crew, and gets its instructions from the operator", async () => {
  const { layout, names, root, run } = setup();
  const { code, json } = await run("crewStart", [COORDINATOR, "--harness", "pi-roam"]);
  expect(json.problems).toEqual([]);
  expect(code).toBe(EXIT_OK);
  expect(json.sessions).toMatchObject([
    {
      action: "created",
      crew: COORDINATOR,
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
  ).toContain(`node /kit/dist/cli.js --root ${root} help`);
});

it("prints a report as text, with its problems on stderr", async () => {
  const { roam, run } = setup();
  roam.failure = "its socket does not answer";
  const { code, err, out } = await run("crewStart", [COORDINATOR, "--harness", "pi-roam"], "text");
  expect(code).toBe(EXIT_INVALID);
  expect(out).toMatch(/\n$/u);
  expect(err).toMatch(/^error: .*\n$/u);
});

it("transfers the lead to a session that it starts first", async () => {
  const { names, roam, run } = setup();
  await run("crewStart", [`${GAME}/art`, "--harness", "pi-roam"]);
  const args = [CREW, `${GAME}/art`, "--harness", "pi-roam"];
  const { code, json } = await run("crewTransfer", args);
  expect(json.problems).toEqual([]);
  expect(code).toBe(EXIT_OK);
  expect(json).toMatchObject({
    crews: [
      { crew: CREW, harness: "pi-roam", lead: "archie-tech-pi-roam", previous: "archie-tech" },
      { crew: `${GAME}/art`, lead: "archie-art-pi-roam", previous: "archie-art" },
    ],
    schema: 1,
    sessions: [{ action: "created", name: "archie-tech-pi-roam" }],
  });
  expect(roam.sessions.size).toBe(2);
  expect(names(CREW)).toEqual(["archie-tech-pi-roam", "archie-tech"]);
  // Now each crew has the session, so nothing starts.
  expect((await run("crewTransfer", args, "text")).out).toBe(
    `archie-tech-pi-roam (pi-roam) already leads ${CREW}\n` +
      `archie-art-pi-roam (pi-roam) already leads ${GAME}/art\n`,
  );
});

it("keeps the lead when the session of the transfer does not start", async () => {
  const { names, roam, run } = setup();
  roam.failure = "its socket does not answer";
  const { code, json } = await run("crewTransfer", [CREW, "--harness", "pi-roam"]);
  expect(code).toBe(EXIT_INVALID);
  expect(json.crews).toEqual([]);
  expect(json.problems.map((found: { code: string }) => found.code)).toContain("lead-not-changed");
  expect(names(CREW)).toEqual(["archie-tech"]);
});

it("refuses to start in a root without launch settings", async () => {
  const { run } = setup(null);
  const started = await run("crewStart", []);
  expect([started.code, JSON.parse(started.err).error]).toEqual([
    EXIT_REFUSED,
    "launch-not-configured",
  ]);
  const transferred = await run("crewTransfer", [CREW, "--harness", "pi-roam"]);
  expect([transferred.code, JSON.parse(transferred.err).error]).toEqual([
    EXIT_REFUSED,
    "session-missing",
  ]);
});

it.each([
  ["crewStart", ["--session", "archie-tech", "--harness", "claude"], /cannot be combined/u],
  ["crewStop", [], /ADDRESS, --session, --harness or --all is required/u],
  ["crewRestart", ["--now"], /is required/u],
  ["crewRegroup", ["--all", CREW], /--all cannot be combined/u],
  ["crewInstruct", ["--all", "--harness", "claude"], /--all cannot be combined/u],
  ["crewStart", ["--harness", "other"], /harness/u],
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
  const stopped = await run("crewStop", [`${GAME}/art`]);
  expect(stopped.json.problems).toEqual([]);
  expect(stopped).toMatchObject({
    code: EXIT_OK,
    json: { sessions: [{ action: "already-stopped", name: "archie-art" }] },
  });
  const regrouped = await run("crewRegroup", ["--session", "archie-art", "--when-idle"]);
  expect(regrouped.json.sessions).toMatchObject([{ action: "unchanged", name: "archie-art" }]);
  const instructed = await run("crewInstruct", ["--harness", "codex"]);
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
    json: { pane: "%7", schema: 4, state: "unmanaged" },
  });
});
