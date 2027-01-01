import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";
import { makeFixture } from "../core/testFixtures.ts";
import { ReasonedStoreError, StoreError } from "../store/types.ts";
import { cliAt, runCli } from "../testCli.ts";
import { classify, incompleteFailure, isoInstant, Usage, verbFamily } from "./args.ts";
import { REASONS } from "./refusals.ts";

async function run(env: NodeJS.ProcessEnv, root: string, ...argv: string[]) {
  const { code, err, out } = await cliAt(root, "/nonexistent", env)(...argv);
  return { code, err, out };
}

describe("the verb wrapper", () => {
  it.each([
    // A repeated single-value option is refused before the verb runs; once, the verb runs.
    [["question", "list", "--state", "pending"], EXIT_OK, "question list"],
    [["work", "take", "ck-0001", "--parent", "a"], EXIT_REFUSED, "work take"],
  ] as const)("refuses a repeated option to %j", async (argv, once, command) => {
    const { root } = makeFixture();
    const [option, value] = argv.slice(-2) as [string, string];
    expect((await run({}, root, ...argv)).code).toBe(once);
    expect(await run({}, root, ...argv, option, value)).toEqual({
      code: EXIT_USAGE,
      err:
        `coordination-kit: ${option} is given more than once\n` +
        `Hint: run coordination-kit ${command} --help\n`,
      out: "",
    });
  });

  it("refuses a repeated boolean flag before the verb runs", async () => {
    const { root } = makeFixture();
    const flag = "--peek";
    expect(await run({}, root, "msg", "list", flag, flag)).toEqual({
      code: EXIT_USAGE,
      err:
        `coordination-kit: ${flag} is given more than once\n` +
        "Hint: run coordination-kit msg list --help\n",
      out: "",
    });
  });

  it.each([
    ["msg close", ["msg", "close", " "], "a positional argument is blank"],
    ["question list", ["question", "list", "--state", ""], "--state is blank"],
  ] as const)("refuses a blank argument to %s", async (command, argv, message) => {
    const { root } = makeFixture();
    expect(await run({}, root, ...argv)).toEqual({
      code: EXIT_USAGE,
      err: `coordination-kit: ${message}\nHint: run coordination-kit ${command} --help\n`,
      out: "",
    });
  });

  it("names a flag given a value without repeating it", async () => {
    const { root } = makeFixture();
    expect((await run({}, root, "msg", "list", "--peek=/DO_NOT_PRINT")).err).toBe(
      "coordination-kit: --peek takes no value\nHint: run coordination-kit msg list --help\n",
    );
  });

  it.each([
    [["-x/DO_NOT_PRINT"], "unknown option -x"],
    [["--state"], "--state needs a value"],
  ] as const)(
    "names the problem with malformed arguments %j without repeating them",
    async (args, message) => {
      const { root } = makeFixture();
      expect(await run({}, root, "question", "list", ...args)).toEqual({
        code: EXIT_USAGE,
        err: `coordination-kit: ${message}\nHint: run coordination-kit question list --help\n`,
        out: "",
      });
    },
  );

  it("names a required registered option without rendering supplied values", async () => {
    const { root } = makeFixture();
    expect(await run({}, root, "question", "open", "--work", "DO_NOT_PRINT")).toEqual({
      code: EXIT_USAGE,
      err:
        "coordination-kit: give exactly one of --text or --text-file\n" +
        "Hint: run coordination-kit question open --help\n",
      out: "",
    });
  });

  it.each(["answer", "cancel"])("names a missing positional ID of question %s", async (verb) => {
    const { root } = makeFixture();
    expect(await run({}, root, "question", verb, "--text", "x", "--reason", "x")).toMatchObject({
      code: EXIT_USAGE,
    });
    const option = verb === "answer" ? "--text" : "--reason";
    expect(await run({}, root, "question", verb, option, "x")).toEqual({
      code: EXIT_USAGE,
      err: `coordination-kit: ID is required\nHint: run coordination-kit question ${verb} --help\n`,
      out: "",
    });
  });

  it.each([
    [["work", "show"], "WORK"],
    [["msg", "close"], "ID"],
    [["role", "rename", "archies-dog-walks/tech"], "PROJECT/NEW"],
    [["harness", "extension"], "HARNESS"],
  ] as const)("names the missing positional argument of %j", async (argv, name) => {
    const { root } = makeFixture();
    expect(await run({}, root, ...argv)).toEqual({
      code: EXIT_USAGE,
      err:
        `coordination-kit: ${name} is required\n` +
        `Hint: run coordination-kit ${argv.slice(0, 2).join(" ")} --help\n`,
      out: "",
    });
  });

  it.each([
    ["session", "remove"],
    ["work", "sync"],
  ])("gives one message for a second positional argument to %s %s", async (...command) => {
    const { root } = makeFixture();
    expect(await run({}, root, ...command, "a", "/DO_NOT_PRINT")).toEqual({
      code: EXIT_USAGE,
      err:
        "coordination-kit: unexpected argument\n" +
        `Hint: run coordination-kit ${command.join(" ")} --help\n`,
      out: "",
    });
  });

  it("prints text by default, and refuses a --format other than text or json", async () => {
    const { root } = makeFixture();
    for (const format of ["markdown", "html"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await runCli(root, {}, ["status", "--format", format])).toMatchObject({
        code: EXIT_USAGE,
        err: "coordination-kit: --format must be text or json\nHint: run coordination-kit --help\n",
        out: "",
      });
    }
    const status = (...argv: string[]) => runCli(root, {}, ["status", ...argv]);
    const text = await status();
    expect(text).toMatchObject({ code: EXIT_INVALID, err: "", json: null });
    expect(await status("--format", "text")).toEqual(text);
    expect((await status("--format=json")).json).toMatchObject({ schema: 10 });
  });

  it("names an unknown command word and accepts --help anywhere before --", async () => {
    const { root } = makeFixture();
    expect(await run({}, root, "work", "lst")).toEqual({
      code: EXIT_USAGE,
      err:
        'coordination-kit: unknown command "lst"; work takes list, show, history, new, take, drop, ' +
        "block, unblock, review, close, sync\nHint: run coordination-kit work --help\n",
      out: "",
    });
    expect(await run({}, root, "bogus")).toEqual({
      code: EXIT_USAGE,
      err: 'coordination-kit: unknown command "bogus"\nHint: run coordination-kit --help\n',
      out: "",
    });
    const help = await run({}, root, "work", "close", "--help");
    expect(help).toMatchObject({ code: EXIT_OK, err: "" });
    for (const argv of [
      ["work", "--help", "close"],
      ["--help", "work", "close"],
      ["work", "close", "ck-0001", "--evidence", "ref", "-h"],
      ["work", "close", "--help", "--unknown"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run({}, root, ...argv)).toEqual(help);
    }
    // After --, --help is the item argument, which is malformed as one.
    expect((await run({}, root, "work", "close", "--", "--help")).err).toContain("WORK must be ");
  });

  it("reports a verb's failures by the one exit-code rule", async () => {
    const failing = (error: Error) =>
      verbFamily(() => ({}))(
        "x run",
        {},
        () => {
          throw error;
        },
        String,
      );
    const cases = [
      [new Error("unexpected"), EXIT_INVALID, "coordination-kit: unexpected\n"],
      [
        new StoreError("journal-busy"),
        EXIT_INVALID,
        `coordination-kit: journal-busy: ${REASONS["journal-busy"]}\n`,
      ],
      // A refusal is `REASON (CODE)` in text, with the reason of its code when it has none of its
      // own, or the code alone.
      [
        new StoreError("owner-mismatch"),
        EXIT_REFUSED,
        `coordination-kit: ${REASONS["owner-mismatch"]} (owner-mismatch)\n`,
      ],
      [new StoreError("chain-broken"), EXIT_REFUSED, "coordination-kit: chain-broken\n"],
      [
        new ReasonedStoreError("session-unknown", "nobody"),
        EXIT_REFUSED,
        "coordination-kit: nobody (session-unknown)\n",
      ],
      [
        new Usage("--example must be one of a, b"),
        EXIT_USAGE,
        "coordination-kit: --example must be one of a, b\nHint: run coordination-kit x run --help\n",
      ],
    ] as const;
    for (const [error, code, err] of cases) {
      const output = { err: "", out: "" };
      const io = {
        cwd: "/",
        env: {},
        err: (text: string) => (output.err += text),
        out: (text: string) => (output.out += text),
      };
      // eslint-disable-next-line no-await-in-loop
      expect({ code: await failing(error)(io, "/", []), ...output }).toEqual({
        code,
        err,
        out: "",
      });
    }
  });

  it("refuses a root without its configuration without echoing its path", async () => {
    const missing = join(makeFixture().base, "DO_NOT_PRINT");
    const path = join(missing, "coordination-kit.json");
    const reason =
      "coordination-kit.json does not exist; run init, or name the root with --workspace";
    const result = await run({}, missing, "question", "list");
    expect(result).toEqual({
      code: EXIT_REFUSED,
      err: `${JSON.stringify({ error: "config-missing", reason })}\n`,
      out: "",
    });
    expect(result.err).not.toContain(path);
    expect(result.err).not.toContain("DO_NOT_PRINT");
  });
});

describe("isoInstant", () => {
  it("reads a bare date as midnight UTC and refuses an invalid date or a time without a timezone", () => {
    expect(isoInstant("2026-12-17")).toBe("2026-12-17T00:00:00.000Z");
    expect(isoInstant("2026-12-17T10:30+02:00")).toBe("2026-12-17T08:30:00.000Z");
    expect(isoInstant("2026-12-17T10:30:05.250Z")).toBe("2026-12-17T10:30:05.250Z");
    expect(isoInstant("2028-02-29")).toBe("2028-02-29T00:00:00.000Z");
    for (const value of [
      "2026-12-17T10:30",
      "2026-12-17T10:30:00",
      "yesterday",
      "2026-13-40",
      "2026-02-29",
      "2026-02-31T10:30Z",
    ]) {
      expect(() => isoInstant(value), value).toThrow(Usage);
    }
  });
});

describe("incompleteFailure", () => {
  it("keeps a refusal a retry cannot clear and reports anything else as status-incomplete", () => {
    const corrupt = new StoreError("journal-corrupt");
    expect(incompleteFailure(corrupt)).toBe(corrupt);
    for (const cause of [new StoreError("journal-busy"), new Error("EIO"), undefined]) {
      expect(classify(incompleteFailure(cause))).toEqual({
        exit: EXIT_INVALID,
        message: "status-incomplete",
      });
    }
  });
});
