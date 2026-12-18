import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "./cli.ts";
import { parseOptions, Usage } from "./commands/args.ts";
import { SPECS } from "./commands/spec.ts";
import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "./core/cli/io.ts";
import { VERSION } from "./core/cli/version.ts";
import { loadLayout } from "./core/configuration/layout.ts";
import { coordinatorConfig, makeFixture, registryInput, TEST_CLOCK } from "./core/testFixtures.ts";
import type { Registry } from "./registry/schema.ts";
import { createRegistry } from "./registry/store.ts";

async function dispatch(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const code = await main(
    { cwd: "/nonexistent", env: {}, err: (text) => (err += text), out: (text) => (out += text) },
    argv,
  );
  return { code, err, out };
}

function run(root: string, ...argv: string[]) {
  return dispatch(...argv, "--root", root);
}

function withRegistry(root: string): void {
  createRegistry(
    TEST_CLOCK,
    loadLayout(root),
    registryInput() as unknown as Omit<Registry, "revision" | "updatedAt">,
  );
}

describe("dispatcher", () => {
  it("prints usage for help and rejects unknown commands", async () => {
    const { root } = makeFixture();
    const help = await run(root, "--help");
    expect(help.code).toBe(EXIT_OK);
    expect(help.out).toContain("coordination-kit msg inbox --peek");
    expect(help.out).toContain("coordination-kit role join ADDRESS");
    expect(help.out).toContain("coordination-kit help work list");
    expect(help.out).not.toContain("store retire");
    expect(help.out).not.toContain("--id");
    expect(help.out).not.toContain("check-config");
    const topics = help.out.split("Topics:\n")[1]!.split("\n\n")[0]!;
    const listed = topics.split("\n").flatMap((line) => line.trim().split(/ {2,}/)[1]!.split(", "));
    const expected = Object.keys(SPECS).map((name) => name.split(" ")[0]);
    expect(listed.sort()).toEqual([...new Set(expected)].sort());
    expect(await run(root, "scheduled-once")).toMatchObject({ code: EXIT_USAGE });
    expect(await run(root, "run", "--game", "archies-dog-walks")).toMatchObject({
      code: EXIT_USAGE,
    });
    expect((await run(root, "work", "check", "--unknown")).code).toBe(EXIT_USAGE);
  });

  it("preserves global help and version output with a trailing root", async () => {
    const root = "/nonexistent";
    const help = await run(root, "help");
    expect(help.code).toBe(EXIT_OK);
    expect(await run(root, "--help")).toEqual(help);
    expect(await run(root, "--version")).toEqual({ code: EXIT_OK, out: `${VERSION}\n`, err: "" });
    const json = await run(root, "--version", "--json");
    expect(json.code).toBe(EXIT_OK);
    expect(json.err).toBe("");
    expect(JSON.parse(json.out)).toEqual({
      schema: 1,
      version: VERSION,
      distSha256: "0".repeat(64),
    });
    // Global options go anywhere before --, in either form.
    expect(await run(root, "work", "list", "--version")).toEqual(await run(root, "--version"));
    expect(await run(root, "--format=json", "--version")).toEqual(json);
    expect(await run(root, "--version", "--format", "json")).toEqual(json);
  });

  it("prints one noun help for --help, -h, help NOUN and a bare noun", async () => {
    const work = await dispatch("work", "--help");
    expect(work).toMatchObject({ code: EXIT_OK, err: "" });
    expect(work.out).toContain("work list [TEXT]");
    expect(work.out).toContain("work show WORK");
    expect(work.out).not.toContain("work find");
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
    expect(work.out).toContain("work graph [WORK]");
    expect(work.out).toContain("work why DECISION");
    expect(await dispatch("-h")).toEqual(await dispatch("--help"));
  });

  it("describes the global options for every command", async () => {
    const root =
      "--root DIR          The root; else COORDINATION_KIT_ROOT, else the working directory.";
    const commands = [["work", "list"], ["check"], ["status"], ["msg", "send"]];
    const helps = await Promise.all(commands.map((command) => dispatch("help", ...command)));
    const short = await Promise.all(commands.map((command) => dispatch(...command, "-h")));
    for (const [index, help] of helps.entries()) {
      expect(help.out, commands[index]!.join(" ")).toContain(root);
      expect(short[index]).toEqual(help);
    }
  });

  it.each([
    ["task", "list"],
    ["docs", "audit"],
    ["docs", "compact"],
    ["work", "check"],
    ["work", "report"],
    ["work", "find", "text"],
    ["work", "evidence", "ck-0001"],
    ["work", "finish", "ck-0001"],
    ["work", "review", "ck-0001"],
    ["join", "game-coordinator"],
    ["rename", "art-kit", "paint-kit"],
    ["wake", "channel"],
    ["msg", "peek"],
    ["msg", "transfer", "x"],
    ["graph", "show"],
    ["graph", "why", "x"],
    ["question", "link", "q-1"],
  ])("rejects the removed command %s %s", async (...argv) => {
    expect(await dispatch(...argv)).toMatchObject({ code: EXIT_USAGE, out: "" });
  });

  it("shows positional IDs in exact help and topics", async () => {
    const topic = await dispatch("help", "question");
    expect(topic.out).toContain("question open [SAFE_ID] --title TEXT");
    expect(topic.out).not.toContain("--id");
    const exact = await dispatch("question", "open", "--help");
    expect(exact.out).toContain(
      "question open [SAFE_ID] --title TEXT [--work [APP:]WORK_ID] [--option LABEL ...]",
    );
    expect((await dispatch("msg", "close", "--help")).out).toContain(
      "--continue work:[APP:]WORK_ID|question:ID|message:ID",
    );
    expect(exact.out).not.toContain("--options-file");
    expect((await dispatch("help", "role")).out).toContain("role check [ADDRESS...]");
    expect((await dispatch("help", "work")).out).toContain("work verify WORK [--ci-timeout ");
  });

  it("keeps store prune as the only store-shrinking path", async () => {
    const store = await dispatch("help", "store");
    expect(store.code).toBe(EXIT_OK);
    expect(store.out).toContain("store prune");
    expect(store.out).not.toContain("store history");
    expect((await dispatch("store", "history", "prune")).code).toBe(EXIT_USAGE);
    expect(store.out).not.toContain("store compaction");
    expect((await dispatch("store", "compaction", "plan")).code).toBe(EXIT_USAGE);
    expect((await dispatch("store", "history", "reset")).code).toBe(EXIT_USAGE);
  });

  it("rejects the retired scope flag for handoff open", () => {
    expect(() => parseOptions(SPECS["handoff open"].options, ["--scope", "all"])).toThrow(Usage);
  });

  it("requires positional syntax for every supplied ID", () => {
    const commands = Object.entries(SPECS).filter(([, spec]) => "id" in spec.options);
    expect(commands).toHaveLength(12);
    for (const [, { options }] of commands) {
      const parse = (...args: string[]) => parseOptions(options, args);
      expect(parse("item")).toEqual({ positionals: [], values: { id: "item" } });
      expect(() => parse("--id", "item")).toThrow(Usage);
      expect(() => parse("--id=-item")).toThrow(Usage);
      expect(parse("--", "-item")).toEqual({ positionals: [], values: { id: "-item" } });
      expect(() => parse("item", "--id=item")).toThrow(Usage);
    }
  });

  it("rejects retired ID flags before reading the workspace", async () => {
    const commands = Object.entries(SPECS).filter(([, spec]) => "id" in spec.options);
    await Promise.all(
      commands.map(async ([name]) => {
        const words = name.split(" ");
        const help = await dispatch(...words, "--help");
        expect(help.code).toBe(EXIT_OK);
        expect(help.out).not.toContain("--id");
        expect(await dispatch(...words, "--id", "item")).toMatchObject({
          code: EXIT_USAGE,
          out: "",
        });
        expect(await dispatch(...words, "--id=item")).toMatchObject({
          code: EXIT_USAGE,
          out: "",
        });
      }),
    );
  });

  it.each([
    ["question", "open", "q1", "--title", "Title", "--id", "q2"],
    ["hold", "release", "h", "--id=h"],
    ["work", "cancel", "one", "two"],
    ["status", "--repository-root", "repo"],
    ["work", "list", "--repository-root", "repo"],
    ["check", "--coordinator-root", "workspace"],
    ["status", "--root", "one", "--coordinator-root=two"],
    ["work", "list", "--", "--root", "one"],
  ])("refuses ambiguous or misplaced arguments for %s %s", async (...argv) => {
    expect(await dispatch(...argv)).toMatchObject({ code: EXIT_USAGE, out: "" });
  });

  it("prints the shared usage hint for an unknown status flag", async () => {
    const result = await dispatch("status", "--formt", "json");
    expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(result.err).toBe(
      "coordination-kit: unknown option\nHint: run coordination-kit status --help\n",
    );
  });

  it("prints scoped help before reading configuration or running the command", async () => {
    const help = await run("/nonexistent", "msg", "send", "--help");
    expect(help).toMatchObject({ code: EXIT_OK, err: "" });
    expect(help.out).toContain("usage: coordination-kit msg send");
    expect(help.out).toContain("--to ADDRESS");
    expect(help.out).toContain("--root DIR");
    expect(help.out).not.toContain("role check");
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
    expect(await dispatch(`--root=${root}`, "status")).toEqual(separated);
    expect(await dispatch("status", `--root=${root}`)).toEqual(separated);
    expect(await run(root, "--version", "--root=/other")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("--root is given more than once"),
      out: "",
    });
    expect(await dispatch("--version", "--root=")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("--root needs a value"),
      out: "",
    });
    expect(await dispatch("check", "--", "--root", root)).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("\nHint: run coordination-kit check --help\n"),
      out: "",
    });
  });

  it.each([
    { argv: ["help", "--typo"] },
    { argv: ["help", "msg", "send", "extra"] },
    { argv: ["work", "--", "-h"] },
    { argv: ["help", "unknown"] },
    { argv: ["--version", "--version"] },
    { argv: ["--version", "--json", "--json"] },
    { argv: ["--version", "--json", "extra"] },
  ])("rejects invalid global arguments $argv", async ({ argv }) => {
    const result = await run("/nonexistent", ...argv);
    expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(result.err).toMatch(
      /^coordination-kit: [^\n]+\nHint: run coordination-kit [a-z ]*--help\n$/,
    );
  });
});

describe("retired commands", () => {
  it("rejects every removed protocol, ledger and legacy message command as unknown", async () => {
    for (const argv of [
      ["protocol", "status"],
      ["protocol", "enroll-self"],
      ["ledger", "show"],
      ["message", "send"],
      ["message", "retire-spool"],
      ["inbox"],
      ["inbox", "--help"],
      ["inbox", "snapshot"],
      ["inbox", "ack"],
      ["events", "flush"],
      ["store", "cutover"],
      ["claude", "ready"],
      ["codex", "ready"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const result = await run("/nonexistent", ...argv);
      expect(result, argv.join(" ")).toMatchObject({
        code: EXIT_USAGE,
        err: expect.stringMatching(
          /^coordination-kit: unknown command "\w+"\nHint: run coordination-kit (\w+ )?--help\n$/,
        ),
        out: "",
      });
    }
  });
});

describe("role check", () => {
  it("refuses a missing registry, not as a usage error", async () => {
    const { root } = makeFixture();
    const absent = await run(root, "role", "check");
    expect(absent).toEqual({
      code: EXIT_REFUSED,
      err: '{"error":"registry-missing"}\n',
      out: "",
    });
    expect((await run(root, "role", "check", "--harness", "claude")).code).toBe(EXIT_USAGE);
    expect((await run(root, "role", "check", "Bad App")).code).toBe(EXIT_USAGE);
  });

  it("refuses an unknown app or role with exit 3 and a malformed address as usage", async () => {
    const { root } = makeFixture();
    withRegistry(root);
    const unknown = await run(root, "role", "check", "nobody");
    expect(unknown).toEqual({ code: EXIT_REFUSED, err: '{"error":"address-unknown"}\n', out: "" });
    const role = await run(root, "role", "check", "archies-dog-walks/nobody");
    expect(role).toEqual({ code: EXIT_REFUSED, err: '{"error":"address-unknown"}\n', out: "" });
    const malformed = await run(root, "role", "check", "a/b/c");
    expect(malformed).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(malformed.err).toContain("must be APP or APP/ROLE");
  });
});

describe("configuration and registry refusals", () => {
  it("refuses an invalid configuration with config-invalid and its issues on one line", async () => {
    const { root } = makeFixture();
    const configFile = join(root, "coordination-kit.json");
    writeFileSync(configFile, "{");
    expect(await run(root, "role", "list")).toEqual({
      code: EXIT_REFUSED,
      err: '{"error":"config-invalid","reason":"/: invalid JSON"}\n',
      out: "",
    });
    writeFileSync(configFile, JSON.stringify({ ...coordinatorConfig(), extra: 1, other: 2 }));
    expect(await run(root, "msg", "inbox")).toEqual({
      code: EXIT_REFUSED,
      err: '{"error":"config-invalid","reason":"/extra: unknown key; /other: unknown key"}\n',
      out: "",
    });
  });

  it("refuses a missing or invalid registry instead of reporting it as transient", async () => {
    const { root } = makeFixture();
    const send = () => run(root, "msg", "send", "--to", "game-coordinator", "--body", "Hi.");
    expect(await send()).toEqual({
      code: EXIT_REFUSED,
      err: '{"error":"registry-missing"}\n',
      out: "",
    });
    withRegistry(root);
    const registryFile = loadLayout(root).registryFile;
    writeFileSync(registryFile, "{");
    expect(await send()).toEqual({
      code: EXIT_REFUSED,
      err: '{"error":"registry-invalid","reason":"/: invalid JSON"}\n',
      out: "",
    });
    writeFileSync(registryFile, "{}");
    const invalid = await run(root, "role", "list");
    expect(invalid).toMatchObject({ code: EXIT_REFUSED, out: "" });
    expect(JSON.parse(invalid.err)).toMatchObject({
      error: "registry-invalid",
      reason: expect.stringContaining("/schema: "),
    });
  });
});

describe("root", () => {
  it("takes --root, then COORDINATION_KIT_ROOT, then the working directory, never DELIVERY_KIT_ROOT", async () => {
    const { root } = makeFixture();
    withRegistry(root);
    const list = (cwd: string, env: NodeJS.ProcessEnv, ...argv: string[]) =>
      main({ cwd, env, err: () => undefined, out: () => undefined }, [...argv, "question", "list"]);
    expect(await list("/nonexistent", { COORDINATION_KIT_ROOT: root })).toBe(EXIT_OK);
    expect(await list(root, { COORDINATION_KIT_ROOT: "" })).toBe(EXIT_OK);
    expect(
      await list("/nonexistent", { COORDINATION_KIT_ROOT: "/nonexistent" }, "--root", root),
    ).toBe(EXIT_OK);
    expect(
      await list("/nonexistent", { COORDINATION_KIT_ROOT: "", DELIVERY_KIT_ROOT: root }),
    ).not.toBe(EXIT_OK);
  });
});
