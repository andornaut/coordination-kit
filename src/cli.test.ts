import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main, pinnedCli } from "./cli.ts";
import { parseOptions, Usage } from "./commands/args.ts";
import { NOT_BY_HAND, SPECS } from "./commands/spec.ts";
import { PACKAGE } from "./core/cli/installed.ts";
import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "./core/cli/io.ts";
import { VERSION } from "./core/cli/version.ts";
import { rememberWorkspace } from "./core/configuration/findWorkspace.ts";
import { loadLayout } from "./core/configuration/layout.ts";
import {
  coordinatorConfig,
  makeFixture,
  scratchDirectory,
  writeUserConfig,
} from "./core/testFixtures.ts";
import { fixtureSessions, registerSessions } from "./registry/testRegistry.ts";
import { runCli } from "./testCli.ts";

async function dispatch(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const { code, err, out } = await runCli("/nonexistent", {}, argv);
  return { code, err, out };
}

function run(root: string, ...argv: string[]) {
  return dispatch(...argv, "--workspace", root);
}

function withRegistry(root: string): void {
  registerSessions(loadLayout(root), fixtureSessions());
}

describe("dispatcher", () => {
  it("prints usage for help and rejects unknown commands", async () => {
    const { root } = makeFixture();
    const help = await run(root, "--help");
    expect(help.code).toBe(EXIT_OK);
    expect(help.out).toContain("coordination-kit msg list --peek");
    expect(help.out).toContain("coordination-kit session join ADDRESS");
    expect(help.out).toContain("connects the agent sessions on this machine");
    const [plain, ...topics] = help.out.split("Commands:\n")[1]!.split("\n\n")[0]!.split("\n");
    const listed = [
      ...plain!.trim().split(", "),
      ...topics.flatMap((line) => {
        const [topic, verbs] = line.trim().split(/ {2,}/);
        return verbs!.split(", ").map((verb) => `${topic} ${verb}`);
      }),
    ];
    // The commands that a harness runs are listed apart from the others.
    expect(help.out).toContain(
      "Run by harnesses and the shell, not by hand:\n" +
        "  session observe, wake next, harness extension, completion suggest",
    );
    expect([...listed, ...NOT_BY_HAND].sort()).toEqual(Object.keys(SPECS).sort());
  });

  it("preserves global help and version output with a trailing root", async () => {
    const root = "/nonexistent";
    const help = await run(root, "help");
    expect(help.code).toBe(EXIT_OK);
    expect(await run(root, "--help")).toEqual(help);
    expect(await run(root, "--version")).toEqual({ code: EXIT_OK, out: `${VERSION}\n`, err: "" });
    const json = await run(root, "--version", "--format", "json");
    expect(json.code).toBe(EXIT_OK);
    expect(json.err).toBe("");
    expect(JSON.parse(json.out)).toEqual({
      schema: 1,
      version: VERSION,
      interface: 0,
      distSha256: "0".repeat(64),
    });
    // Global options go anywhere before --, in either form.
    expect(await run(root, "work", "list", "--version")).toEqual(await run(root, "--version"));
    expect(await run(root, "--format=json", "--version")).toEqual(json);
  });

  it.each([
    ["review", /^# Work review\n/u],
    ["setup", /^# Set up Coordination Kit\n/u],
    ["status", /one table: Work, State, Next step/u],
    ["use", /^# Use Coordination Kit\n/u],
    ["work", /^- A session joins its role once/u],
  ])("prints the %s instructions in both formats, without a configuration", async (name, body) => {
    expect((await dispatch("instructions", "list")).out).toMatch(new RegExp(`^${name}: `, "mu"));
    const text = await dispatch("instructions", "show", name);
    expect(text).toMatchObject({ code: EXIT_OK, err: "" });
    expect(text.out).toMatch(body);
    const json = await dispatch("--format=json", "instructions", "show", name);
    expect(JSON.parse(json.out)).toEqual({ instructions: text.out, schema: 1 });
  });

  it("refuses an unknown name of instructions as usage, naming the known ones", async () => {
    expect(await dispatch("instructions", "show", "nope")).toEqual({
      code: EXIT_USAGE,
      err:
        "coordination-kit: NAME must be use, setup, work, status or review\n" +
        "Hint: run coordination-kit instructions show --help\n",
      out: "",
    });
  });

  it("prints one noun help for --help, -h, help NOUN and a bare noun", async () => {
    const work = await dispatch("work", "--help");
    expect(work).toMatchObject({ code: EXIT_OK, err: "" });
    expect(work.out).toContain("work list [PROJECT...]");
    expect(work.out).toContain("work show WORK");
    expect(work.out).toMatch(/\n\nRun coordination-kit work VERB --help for details\.\n$/u);
    expect(await dispatch("help", "work")).toEqual(work);
    expect(await dispatch("work", "-h")).toEqual(work);
    expect(await dispatch("work")).toEqual({
      code: EXIT_USAGE,
      err: "coordination-kit: work needs a verb\nHint: run coordination-kit work --help\n",
      out: "",
    });
    expect(await dispatch()).toEqual({
      code: EXIT_USAGE,
      err: "coordination-kit: missing command\nHint: run coordination-kit --help\n",
      out: "",
    });
    expect(await dispatch("-h")).toEqual(await dispatch("--help"));
  });

  it.each(Object.entries(SPECS))(
    "prints %s help with every option it parses and the global options, and refuses an unknown option",
    async (command, { options }) => {
      const words = command.split(" ");
      const help = await dispatch(...words, "--help");
      expect(help).toMatchObject({ code: EXIT_OK, err: "" });
      const [usage] = help.out.split("\n\n");
      expect(usage).toContain(`usage: coordination-kit ${command}`);
      // `id` is the positional ID, which the synopsis prints without a flag.
      for (const name of Object.keys(options).filter((name) => name !== "id")) {
        expect(usage).toMatch(new RegExp(`--${name}(?![a-z-])`, "u"));
      }
      expect(help.out).toContain("run coordination-kit help.\n");
      expect(help.out.split("\n").filter((line) => line.length > 100)).toEqual([]);
      expect(await dispatch("help", ...words)).toEqual(help);
      expect(await dispatch(...words, "-h")).toEqual(help);
      // An unknown option is named by the text before `=`, never with its value.
      expect(await dispatch(...words, "--no-such-option=/DO_NOT_PRINT")).toEqual({
        code: EXIT_USAGE,
        err:
          "coordination-kit: unknown option --no-such-option\n" +
          `Hint: run coordination-kit ${command} --help\n`,
        out: "",
      });
    },
  );

  it("leaves the commands that nobody types out of the topics and their verbs", async () => {
    expect((await dispatch("help", "session")).out).not.toContain("session observe");
    expect((await dispatch("session", "nope")).err).not.toContain("observe");
    for (const argv of [
      ["help", "harness"],
      ["harness", "--help"],
      ["harness"],
      ["harness", "x"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await dispatch(...argv)).toEqual({
        code: EXIT_USAGE,
        err: 'coordination-kit: unknown command "harness"\nHint: run coordination-kit --help\n',
        out: "",
      });
    }
    expect((await dispatch("help", "session", "observe")).code).toBe(EXIT_OK);
    expect((await dispatch("help", "harness", "extension")).code).toBe(EXIT_OK);
  });

  it("keeps the top-level help and that of every topic within 100 columns", async () => {
    const nouns = Object.keys(SPECS).flatMap((name) =>
      name.includes(" ") && name !== "harness extension" ? [name.split(" ")[0]!] : [],
    );
    for (const words of [[], ...[...new Set(nouns)].map((noun) => [noun])]) {
      // eslint-disable-next-line no-await-in-loop
      const { code, out } = await dispatch("help", ...words);
      expect(code).toBe(EXIT_OK);
      expect(out.split("\n").filter((line) => line.length > 100)).toEqual([]);
    }
  });

  it("explains the placeholders of a usage line once, as the command takes them", async () => {
    const start = (await dispatch("help", "session", "start")).out;
    expect(start.match(/^ {2}(?:ADDRESS|FILE|HARNESS|WORK): /gmu)).toHaveLength(4);
    expect(start).toContain("  HARNESS: claude, codex, pi, pi-roam, vibe; not vibe with --task");
    expect((await dispatch("help", "wake", "next")).out).toContain(
      "  HARNESS: claude, pi or pi-roam.\n",
    );
  });

  it("requires positional syntax for every supplied ID", () => {
    const commands = Object.entries(SPECS).filter(([, spec]) => "id" in spec.options);
    expect(commands).toHaveLength(3);
    for (const [, { options }] of commands) {
      const parse = (...args: string[]) => parseOptions(options, args);
      expect(parse("item")).toEqual({ positionals: [], values: { id: "item" } });
      expect(() => parse("--id", "item")).toThrow(Usage);
      expect(() => parse("--id=-item")).toThrow(Usage);
      expect(parse("--", "-item")).toEqual({ positionals: [], values: { id: "-item" } });
      expect(() => parse("item", "--id=item")).toThrow(Usage);
    }
  });

  it.each([
    ["question", "open", "q1", "--text", "Title", "--id", "q2"],
    ["msg", "close", "m", "--id=m"],
    ["work", "close", "one", "two"],
    ["status", "--repository-root", "repo"],
    ["work", "list", "--repository-root", "repo"],
    ["check", "--coordinator-root", "workspace"],
    ["status", "--workspace", "one", "--coordinator-root=two"],
    ["msg", "list", "--", "--workspace", "one"],
    ["join", "game-coordinator"],
    ["store", "history", "prune"],
  ])("refuses unknown, ambiguous or misplaced arguments for %s %s", async (...argv) => {
    const result = await dispatch(...argv);
    expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(result.err).toMatch(
      /^coordination-kit: [^\n]+\nHint: run coordination-kit [a-z ]*--help\n$/,
    );
  });

  it("prints scoped help before reading configuration or running the command", async () => {
    const help = await run("/nonexistent", "msg", "send", "--help");
    expect(help).toMatchObject({ code: EXIT_OK, err: "" });
    expect(help.out).toContain("usage: coordination-kit msg send");
    expect(help.out).toContain("--to ADDRESS");
    expect(help.out).not.toContain("session remove");
    for (const rest of [
      ["--help", "--help"],
      ["--help", "--unknown"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run("/nonexistent", "msg", "send", ...rest)).toEqual(help);
    }
    expect(await run("/nonexistent", "msg", "send", "--", "--help")).toMatchObject({
      code: EXIT_USAGE,
      out: "",
    });
  });

  it("accepts one root in either form and leaves tokens after -- for the command", async () => {
    const { root } = makeFixture();
    const separated = await run(root, "status");
    expect(await dispatch(`--workspace=${root}`, "status")).toEqual(separated);
    expect(await dispatch("status", `--workspace=${root}`)).toEqual(separated);
    expect(await run(root, "--version", "--workspace=/other")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("--workspace is given more than once"),
      out: "",
    });
    expect(await dispatch("--version", "--workspace=")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("--workspace needs a value"),
      out: "",
    });
    expect(await dispatch("session", "remove", "--", "--workspace", root)).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("\nHint: run coordination-kit session remove --help\n"),
      out: "",
    });
  });

  it("names an argument too many after a command of help", async () => {
    expect((await dispatch("help", "status", "foo")).err).toMatch(
      /^coordination-kit: unexpected argument\n/u,
    );
  });

  it.each([
    { argv: ["help", "--typo"] },
    { argv: ["help", "msg", "send", "extra"] },
    { argv: ["work", "--", "-h"] },
    { argv: ["help", "unknown"] },
    { argv: ["--version", "--version"] },
    { argv: ["--version", "--json"] },
    { argv: ["--version", "extra"] },
  ])("rejects invalid global arguments $argv", async ({ argv }) => {
    const result = await run("/nonexistent", ...argv);
    expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(result.err).toMatch(
      /^coordination-kit: [^\n]+\nHint: run coordination-kit [a-z ]*--help\n$/,
    );
  });
});

describe("addresses", () => {
  it("refuses an unknown project or role with exit 3 and a malformed address as usage", async () => {
    const { root } = makeFixture();
    expect((await run(root, "session", "list", "--harness", "emacs")).code).toBe(EXIT_USAGE);
    expect((await run(root, "session", "list", "Bad Project")).code).toBe(EXIT_USAGE);
    const unknown = await run(root, "session", "list", "nobody");
    expect(unknown).toEqual({
      code: EXIT_REFUSED,
      err:
        "coordination-kit: game-coordinator: there is no project nobody; session list prints the addresses " +
        "(address-unknown)\n",
      out: "",
    });
    const address = await run(root, "session", "list", "archies-dog-walks/nobody");
    expect(address).toEqual({
      code: EXIT_REFUSED,
      err: expect.stringMatching(
        /: project archies-dog-walks has no role nobody; it has .*\/tech.* \(address-unknown\)\n$/u,
      ),
      out: "",
    });
    const malformed = await run(root, "session", "list", "a/b/c");
    expect(malformed).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(malformed.err).toContain("must be PROJECT or PROJECT/ROLE");
  });
});

describe("configuration and registry refusals", () => {
  it("refuses an invalid configuration with config-invalid and its issues on one line", async () => {
    const { root } = makeFixture();
    const configFile = join(root, "coordination-kit.json");
    writeFileSync(configFile, "{");
    expect(await run(root, "session", "list")).toEqual({
      code: EXIT_REFUSED,
      err: "coordination-kit: game-coordinator: coordination-kit.json: /: invalid JSON (config-invalid)\n",
      out: "",
    });
    writeFileSync(configFile, JSON.stringify({ ...coordinatorConfig(), extra: 1, other: 2 }));
    expect(await run(root, "msg", "list")).toEqual({
      code: EXIT_REFUSED,
      err:
        "coordination-kit: game-coordinator: coordination-kit.json: /extra: unknown key; " +
        "/other: unknown key (config-invalid)\n",
      out: "",
    });
  });

  it("refuses an invalid user configuration only where the launch settings count", async () => {
    const { root } = makeFixture();
    withRegistry(root);
    const file = writeUserConfig({ launch: { mode: "x" } });
    expect(await run(root, "session", "start")).toEqual({
      code: EXIT_REFUSED,
      err:
        `coordination-kit: game-coordinator: ${file}: /launch/mode: ` +
        `must be one of auto, bypass (user-config-invalid)\n`,
      out: "",
    });
    const send = await run(root, "msg", "send", "--to", "game-coordinator", "--body", "Hi.");
    expect(send).toMatchObject({ code: EXIT_OK, err: "" });
  });

  it("refuses an invalid registry instead of reporting it as transient", async () => {
    const { root } = makeFixture();
    const send = () => run(root, "msg", "send", "--to", "game-coordinator", "--body", "Hi.");
    withRegistry(root);
    const registryFile = loadLayout(root).registryFile;
    writeFileSync(registryFile, "{");
    expect(await send()).toEqual({
      code: EXIT_REFUSED,
      err: `coordination-kit: ${registryFile}: /: invalid JSON (registry-invalid)\n`,
      out: "",
    });
    writeFileSync(registryFile, "{}");
    const invalid = await run(root, "session", "list");
    expect(invalid).toMatchObject({ code: EXIT_REFUSED, out: "" });
    expect(invalid.err).toMatch(
      /^coordination-kit: \S+: \/schema: [^\n]+ \(registry-invalid\)\n$/u,
    );
  });
});

describe("root", () => {
  it("takes the option, then the variable, then the working directory", async () => {
    const { root } = makeFixture();
    withRegistry(root);
    const list = (cwd: string, env: NodeJS.ProcessEnv, ...argv: string[]) =>
      main({ cwd, env, err: () => undefined, out: () => undefined }, [...argv, "question", "list"]);
    expect(await list("/nonexistent", { COORDINATION_KIT_WORKSPACE: root })).toBe(EXIT_OK);
    expect(await list(root, { COORDINATION_KIT_WORKSPACE: "" })).toBe(EXIT_OK);
    expect(
      await list(
        "/nonexistent",
        { COORDINATION_KIT_WORKSPACE: "/nonexistent" },
        "--workspace",
        root,
      ),
    ).toBe(EXIT_OK);
    expect(
      await list("/nonexistent", { COORDINATION_KIT_WORKSPACE: "", COORDINATION_KIT_ROOT: root }),
    ).not.toBe(EXIT_OK);
  });
});

describe("pinned CLI", () => {
  const METADATA_ERROR =
    "the pinned package.json is missing, broken or unreadable: reinstall the pinned package";
  const DIST_ERROR =
    "the pinned dist/cli.js is missing or unreadable: reinstall the pinned package";
  const CALLING_ERROR =
    "the calling dist/cli.js is missing or unreadable: reinstall the calling package";

  const calling = (root: string): string => {
    const entry = join(root, "calling/dist/cli.js");
    mkdirSync(join(root, "calling/dist"), { recursive: true });
    writeFileSync(entry, "");
    return entry;
  };
  const install = (root: string, metadata: string | undefined, cli = true): string => {
    const directory = join(root, "node_modules", PACKAGE);
    mkdirSync(join(directory, "dist"), { recursive: true });
    if (metadata !== undefined) {
      writeFileSync(join(directory, "package.json"), metadata);
    }
    if (cli) {
      writeFileSync(join(directory, "dist/cli.js"), "");
    }
    return join(directory, "dist/cli.js");
  };
  const select = (root: string, entry: string, argv: readonly string[] = ["status"]) =>
    pinnedCli({ cwd: root, entry, env: {} }, argv)?.pinned;

  it("falls back for package absence, not for missing metadata", () => {
    const { root } = makeFixture();
    expect(select(root, join(root, "absent-call.js"))).toBeUndefined();
    install(root, undefined);
    expect(() => select(root, calling(root))).toThrow(METADATA_ERROR);
  });

  it.each(["{", "null", '{"version":1}'])("refuses broken metadata %s", (metadata) => {
    const { root } = makeFixture();
    const entry = calling(root);
    install(root, metadata);
    expect(() => select(root, entry)).toThrow(METADATA_ERROR);
  });

  it("takes the copy of the workspace whose project the command names", () => {
    const parent = scratchDirectory("coordination-kit-parent-");
    const there = join(parent, "there");
    mkdirSync(there);
    writeFileSync(
      join(there, "coordination-kit.json"),
      JSON.stringify({ projects: { depot: { path: "." } }, schema: 4 }),
    );
    rememberWorkspace(there);
    const { root } = makeFixture();
    const pinned = install(there, '{"type":"module"}');
    expect(select(root, calling(root), ["status", "depot"])).toBe(realpathSync(pinned));
    expect(select(root, calling(root), ["status"])).toBeUndefined();
  });

  it("completes with the called copy, so that a Tab runs no code of the folder", () => {
    const { root } = makeFixture();
    const entry = calling(root);
    install(root, '{"type":"module"}');
    const suggest = ["completion", "suggest", "--"];
    expect(select(root, entry, [...suggest, "status", ""])).toBeUndefined();
    expect(select(root, entry, [...suggest, "--workspace", root, "status", ""])).toBeUndefined();
    expect(select(root, entry, ["completion", "bash"])).toBeUndefined();
  });

  it("refuses a missing pinned or calling dist/cli.js", () => {
    const { root } = makeFixture();
    const entry = calling(root);
    install(root, '{"type":"module"}', false);
    expect(() => select(root, entry)).toThrow(DIST_ERROR);
    install(root, '{"type":"module"}');
    expect(() => select(root, join(root, "absent-call.js"))).toThrow(CALLING_ERROR);
  });

  it("hands over to another realpath and runs the same realpath itself", () => {
    const { root } = makeFixture();
    const pinned = install(root, '{"type":"module"}');
    expect(select(root, calling(root))).toBe(realpathSync(pinned));
    expect(select(root, pinned)).toBeUndefined();
  });

  it("leaves option and root errors to main", () => {
    const { root } = makeFixture();
    const entry = calling(root);
    install(root, "{");
    expect(select(root, entry, ["--format", "yaml", "status"])).toBeUndefined();
    const linked = scratchDirectory("ck-pinned-root-");
    mkdirSync(join(linked, ".coordination-kit"));
    writeFileSync(join(linked, ".coordination-kit/workspace.json"), "{");
    expect(select(linked, entry)).toBeUndefined();
  });
});
