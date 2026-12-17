import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "./cli.ts";
import { parseOptions, Usage } from "./commands/args.ts";
import { SPECS } from "./commands/spec.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE } from "./core/cli/io.ts";
import { VERSION } from "./core/cli/version.ts";
import { loadLayout } from "./core/configuration/layout.ts";
import { makeFixture, registryInput, TEST_CLOCK } from "./core/testFixtures.ts";
import { createRegistry, type Registry } from "./registry/index.ts";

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
    expect(help.out).toContain("coordination-kit help work find");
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
  });

  it("lists verbs by noun even across different root defaults", async () => {
    const work = await dispatch("work", "--help");
    expect(work).toMatchObject({ code: EXIT_OK, err: "" });
    expect(work.out).toContain("work find DESCRIPTION");
    expect(work.out).toContain("work show ID");
    expect(work.out).not.toContain("task find");
    expect(await dispatch("help", "work")).toEqual(work);
    expect(await dispatch("work", "-h")).toEqual(work);
    expect(await dispatch("work")).toEqual({ code: EXIT_USAGE, err: work.out, out: "" });
    expect((await dispatch("help", "graph")).out).toContain("graph why");
    expect(await dispatch("-h")).toEqual(await dispatch("--help"));
  });

  it("describes the actual root for each entry path", async () => {
    const find = await dispatch("help", "work", "find");
    expect(find.out).toContain("Coordinator workspace");
    expect(await dispatch("work", "find", "-h")).toEqual(find);
    expect((await dispatch("work", "show", "--help")).out).toContain("Repository, defaulting");
    expect((await dispatch("help", "task", "find")).out).toContain("Primary Git checkout");
    expect((await dispatch("help", "docs", "audit")).out).toContain("Repository, defaulting");
  });

  it.each([["status"], ["graph"], ["docs", "audit"], ["docs", "compact"]])(
    "supports a single JSON selector on %s",
    async (...command) => {
      expect(await dispatch(...command, "--json")).toEqual(
        await dispatch(...command, "--format=json"),
      );
      expect((await dispatch(...command, "--json", "--format=json")).code).toBe(EXIT_USAGE);
      expect((await dispatch(...command, "--json", "--json")).code).toBe(EXIT_USAGE);
    },
  );

  it("shows positional IDs in exact help and topics", async () => {
    const topic = await dispatch("help", "question");
    expect(topic.out).toContain("question open [SAFE_ID] --title TEXT");
    expect(topic.out).not.toContain("--id");
    const exact = await dispatch("question", "open", "--help");
    expect(exact.out).toContain(
      "question open [SAFE_ID] --title TEXT [--work WORK_ID] [--option LABEL ...]",
    );
    expect(exact.out).not.toContain("--options-file");
    expect((await dispatch("help", "request", "close")).out).toContain(
      "request close SAFE_ID --reason TEXT [--work WORK_ID]",
    );
    expect((await dispatch("help", "harness")).out).toContain("harness doctor --role ROLE ...");
    expect((await dispatch("help", "work")).out).toContain("work check [--decisions]\n");
  });

  it("lists only nested maintenance paths in topic and exact help", async () => {
    const policy = await dispatch("help", "store", "compaction", "policy");
    expect(policy.code).toBe(EXIT_OK);
    expect(policy.out).toContain("store compaction policy set POLICY_ID --target");
    expect(policy.out).not.toContain("compaction-policy-set");
    expect(policy.out).not.toContain("--id");
    const exact = await dispatch("help", "store", "compaction", "policy", "set");
    expect(exact.out).toContain("store compaction policy set POLICY_ID");
    expect(exact.out).not.toContain("--id");
    expect(policy.out).not.toContain("store compaction reserve");
    expect(await dispatch("store", "compaction", "policy", "-h")).toEqual(policy);
    expect((await dispatch("store", "history", "reset")).code).toBe(EXIT_USAGE);
    expect((await dispatch("store", "history", "reset", "unknown")).code).toBe(EXIT_USAGE);
  });

  it.each(["hold set", "hold policy-set", "store compaction policy set", "handoff open"] as const)(
    "rejects the retired scope flag for %s",
    (command) => {
      expect(() => parseOptions(SPECS[command].options, ["--scope", "all"])).toThrow(Usage);
    },
  );

  it("requires positional syntax for every supplied ID", () => {
    const commands = Object.entries(SPECS).filter(([, spec]) => "id" in spec.options);
    expect(commands).toHaveLength(22);
    for (const [name, { options }] of commands) {
      const rest = name === "handoff state" ? ["prepared"] : [];
      const parse = (...args: string[]) => parseOptions(options, [...args, ...rest], rest.length);
      expect(parse("item")).toEqual({ positionals: rest, values: { id: "item" } });
      expect(() => parse("--id", "item")).toThrow(Usage);
      expect(() => parse("--id=-item")).toThrow(Usage);
      expect(parse("--", "-item")).toEqual({ positionals: rest, values: { id: "-item" } });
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
        const rest = name === "handoff state" ? ["sent"] : [];
        expect(await dispatch(...words, ...rest, "--id", "item")).toMatchObject({
          code: EXIT_USAGE,
          out: "",
        });
        expect(await dispatch(...words, ...rest, "--id=item")).toMatchObject({
          code: EXIT_USAGE,
          out: "",
        });
      }),
    );
  });

  it.each([
    "compaction-plan",
    "compaction-reserve",
    "compaction-cancel",
    "compaction-prepare",
    "compaction-activate",
    "compaction-archive-read",
    "compaction-policy-list",
    "compaction-policy-set",
    "compaction-policy-revoke",
    "history-prune",
    "history-reset-plan",
    "history-reset-prepare",
    "history-reset-activate",
    "history-reset-retire",
  ])("accepts nested help and rejects the retired store %s path", async (verb) => {
    const nested = verb.split("-");
    const help = await dispatch("store", ...nested, "--help");
    expect(help.code).toBe(EXIT_OK);
    expect(help.out).toContain(`usage: coordination-kit store ${nested.join(" ")}`);
    expect(await dispatch("store", verb, "--help")).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(await dispatch("store", verb)).toMatchObject({ code: EXIT_USAGE, out: "" });
  });

  it.each([
    ["question", "open", "q1", "--title", "Title", "--id", "q2"],
    ["hold", "release", "h", "--id=h"],
    ["request", "close", "one", "two", "--reason", "done"],
    ["store", "compaction", "policy", "revoke", "one", "--id", "two", "--approval", "ref"],
    ["status", "--repository-root", "repo"],
    ["work", "find", "id", "--repository-root", "repo"],
    ["docs", "audit", "--coordinator-root", "workspace"],
    ["status", "--root", "one", "--coordinator-root=two"],
    ["work", "check", "--repository-root=one", "--root", "two"],
    ["work", "report", "--repository-root=one", "--repository-root", "two"],
    ["status", "--coordinator-root="],
    ["work", "report", "--repository-root", "--coordinator-root", "two"],
    ["work", "report", "--", "--repository-root", "one"],
  ])("refuses ambiguous or misplaced arguments for %s %s", async (...argv) => {
    expect(await dispatch(...argv)).toMatchObject({ code: EXIT_USAGE, out: "" });
  });

  it("prints the shared usage hint for an unknown status flag", async () => {
    const result = await dispatch("status", "--formt", "json");
    expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(result.err).toContain("Run coordination-kit status --help for accepted syntax.");
  });

  it("prints scoped help before reading configuration or running the command", async () => {
    const help = await run("/nonexistent", "msg", "send", "--help");
    expect(help).toMatchObject({ code: EXIT_OK, err: "" });
    expect(help.out).toContain("usage: coordination-kit msg send");
    expect(help.out).toContain("--to ROLE");
    expect(help.out).toContain("--root DIR");
    expect(help.out).not.toContain("harness doctor");
    const invalid = await Promise.all(
      [
        ["--help", "--help"],
        ["--help", "--unknown"],
        ["--", "--help"],
      ].map((rest) => run("/nonexistent", "msg", "send", ...rest)),
    );
    for (const result of invalid) {
      expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
    }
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
      err: expect.stringContaining("--root needs a directory"),
      out: "",
    });
    expect(await dispatch("work", "check", "--", "--root", root)).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("usage: coordination-kit work check"),
      out: "",
    });
  });

  it.each([
    { argv: ["help", "--typo"] },
    { argv: ["help", "msg", "send", "extra"] },
    { argv: ["work", "--", "-h"] },
    { argv: ["help", "unknown"] },
    { argv: ["--help", "--help"] },
    { argv: ["--version", "--version"] },
    { argv: ["--version", "--json", "--json"] },
    { argv: ["--version", "--json", "extra"] },
  ])("rejects invalid global arguments $argv", async ({ argv }) => {
    const result = await run("/nonexistent", ...argv);
    expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
    expect(result.err).toContain("usage: coordination-kit");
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
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const result = await run("/nonexistent", ...argv);
      expect(result, argv.join(" ")).toMatchObject({
        code: EXIT_USAGE,
        err: expect.stringContaining("usage: coordination-kit COMMAND"),
        out: "",
      });
    }
  });
});

describe("claude ready and codex ready", () => {
  it("reports a missing registry or an unreadable layout as not ready, not as a usage error", async () => {
    const { base, root } = makeFixture();
    const absent = await run(root, "codex", "ready");
    expect(absent.code).toBe(EXIT_INVALID);
    expect(absent.out).toBe("");
    expect(absent.err).toMatch(/^coordination-kit: /);
    const missing = await run(join(base, "no-game-coordinator"), "claude", "ready");
    expect(missing.code).toBe(EXIT_INVALID);
    expect(missing.err).toMatch(/^coordination-kit: /);
    expect((await run(root, "claude", "ready", "--extra")).code).toBe(EXIT_USAGE);
  });
});

describe("coordinator root", () => {
  it("uses DELIVERY_KIT_ROOT when COORDINATION_KIT_ROOT is empty", async () => {
    const { root } = makeFixture();
    withRegistry(root);
    const code = await main(
      {
        cwd: "/nonexistent",
        env: { COORDINATION_KIT_ROOT: "", DELIVERY_KIT_ROOT: root },
        err: () => undefined,
        out: () => undefined,
      },
      ["question", "list"],
    );
    expect(code).toBe(EXIT_OK);
  });
});
