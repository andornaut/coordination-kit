import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../cli.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";
import { makeFixture } from "../core/testFixtures.ts";
import { ReasonedStoreError, StoreError } from "../store/types.ts";
import { classify, incompleteFailure, isoInstant, Usage, verbFamily } from "./args.ts";

async function run(env: NodeJS.ProcessEnv, root: string, ...argv: string[]) {
  let out = "";
  let err = "";
  const code = await main(
    { cwd: "/nonexistent", env, err: (text) => (err += text), out: (text) => (out += text) },
    ["--root", root, ...argv],
  );
  return { code, err, out };
}

describe("the verb wrapper", () => {
  it.each([
    // A repeated single-value option is refused before the verb runs; once, the verb runs.
    [["hold", "list", "--state", "active"], EXIT_OK, "hold list"],
    [["work", "start", "ck-0001", "--parent", "a"], EXIT_REFUSED, "work start"],
    [["graph", "show", "ck-0001", "--depth", "1"], EXIT_REFUSED, "graph show"],
  ] as const)("refuses a repeated option to %j", async (argv, once, command) => {
    const { root } = makeFixture();
    const [option, value] = argv.slice(-2) as [string, string];
    expect((await run({}, root, ...argv)).code).toBe(once);
    expect(await run({}, root, ...argv, option, value)).toEqual({
      code: EXIT_USAGE,
      err:
        `coordination-kit: ${option} must be given once (${command})\n` +
        `Hint: Give ${option} only once. Run coordination-kit ${command} --help for accepted syntax.\n`,
      out: "",
    });
  });

  it("refuses a repeated boolean flag before the verb runs", async () => {
    const { root } = makeFixture();
    const flag = "--retire-projections";
    expect(await run({}, root, "store", "prune", flag, flag)).toEqual({
      code: EXIT_USAGE,
      err:
        `coordination-kit: ${flag} must be given once (store prune)\n` +
        `Hint: Give ${flag} only once. Run coordination-kit store prune --help for accepted syntax.\n`,
      out: "",
    });
  });

  it.each([
    [
      "msg close",
      ["msg", "close", " "],
      "a positional argument is blank",
      "Supply a nonblank positional argument.",
    ],
    [
      "hold list",
      ["hold", "list", "--state", ""],
      "--state is blank",
      "Give --state a nonblank value.",
    ],
  ] as const)("refuses a blank argument to %s", async (command, argv, message, hint) => {
    const { root } = makeFixture();
    expect(await run({}, root, ...argv)).toEqual({
      code: EXIT_USAGE,
      err:
        `coordination-kit: ${message} (${command})\n` +
        `Hint: ${hint} Run coordination-kit ${command} --help for accepted syntax.\n`,
      out: "",
    });
  });

  it.each([
    [["--DO_NOT_PRINT"], "unknown option", "Use only the options listed for this command."],
    [
      ["a", "/DO_NOT_PRINT"],
      "expected at most 1 positional argument(s)",
      "Use the number of arguments shown in the command syntax.",
    ],
    [
      ["--state"],
      "an option is missing its value or takes none",
      "Check which options take values and supply the required values.",
    ],
  ] as const)(
    "guides recovery from malformed arguments %j without repeating them",
    async (args, message, hint) => {
      const { root } = makeFixture();
      expect(await run({}, root, "hold", "list", ...args)).toEqual({
        code: EXIT_USAGE,
        err:
          `coordination-kit: ${message} (hold list)\n` +
          `Hint: ${hint} Run coordination-kit hold list --help for accepted syntax.\n`,
        out: "",
      });
    },
  );

  it("names a required registered option without rendering supplied values", async () => {
    const { root } = makeFixture();
    expect(await run({}, root, "msg", "send", "--body", "DO_NOT_PRINT")).toEqual({
      code: EXIT_USAGE,
      err:
        "coordination-kit: --to is required (msg send)\n" +
        "Hint: Supply --to. Run coordination-kit msg send --help for accepted syntax.\n",
      out: "",
    });
  });

  it("prints the command's own usage message", async () => {
    const { root } = makeFixture();
    expect(await run({}, root, "status", "--format", "html")).toEqual({
      code: EXIT_USAGE,
      err:
        "coordination-kit: --format must be json or markdown (status)\n" +
        "Hint: Run coordination-kit status --help for accepted syntax.\n",
      out: "",
    });
  });

  it("names an unknown command word and accepts --help anywhere before --", async () => {
    const { root } = makeFixture();
    const topic = await run({}, root, "work", "--help");
    expect(await run({}, root, "work", "lst")).toEqual({
      code: EXIT_USAGE,
      err: `coordination-kit: unknown command "lst"\n${topic.out}`,
      out: "",
    });
    const global = await run({}, root, "--help");
    expect(await run({}, root, "bogus")).toEqual({
      code: EXIT_USAGE,
      err: `coordination-kit: unknown command "bogus"\n${global.out}`,
      out: "",
    });
    const help = await run({}, root, "work", "verify", "--help");
    expect(help).toMatchObject({ code: EXIT_OK, err: "" });
    for (const argv of [
      ["work", "--help", "verify"],
      ["--help", "work", "verify"],
      ["work", "verify", "ck-0001", "--evidence", "ref", "-h"],
      ["work", "verify", "--help", "--unknown"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run({}, root, ...argv)).toEqual(help);
    }
    // After --, --help is the item argument.
    expect((await run({}, root, "work", "verify", "--", "--help")).code).toBe(EXIT_REFUSED);
  });

  it("reports a verb's failures by the one exit-code rule", async () => {
    const failing = (error: Error) =>
      verbFamily(() => ({}))("x run", {}, () => {
        throw error;
      });
    const cases = [
      [new Error("unexpected"), EXIT_INVALID, "coordination-kit: unexpected\n"],
      [new StoreError("journal-busy"), EXIT_INVALID, "coordination-kit: journal-busy\n"],
      [new StoreError("not-owner"), EXIT_REFUSED, '{"error":"not-owner"}\n'],
      [
        new ReasonedStoreError("session-held", "phase held"),
        EXIT_REFUSED,
        '{"error":"session-held","reason":"phase held"}\n',
      ],
      [
        new Usage("--example must be one of a, b", { kind: "missing", name: "example" }),
        EXIT_USAGE,
        "coordination-kit: --example must be one of a, b (x run)\n" +
          "Hint: Run coordination-kit x run --help for accepted syntax.\n",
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

  it("refuses a root without its configuration", async () => {
    const missing = join(makeFixture().base, "missing");
    // The reason names the configuration file the root needs.
    expect(await run({}, missing, "hold", "list")).toEqual({
      code: EXIT_REFUSED,
      err: `${JSON.stringify({ error: "config-missing", reason: join(missing, "coordination-kit.json") })}\n`,
      out: "",
    });
  });
});

describe("isoInstant", () => {
  it("reads a bare date as midnight UTC and refuses a time without a timezone", () => {
    expect(isoInstant("2026-12-17")).toBe("2026-12-17T00:00:00.000Z");
    expect(isoInstant("2026-12-17T10:30+02:00")).toBe("2026-12-17T08:30:00.000Z");
    expect(isoInstant("2026-12-17T10:30:05.250Z")).toBe("2026-12-17T10:30:05.250Z");
    for (const value of ["2026-12-17T10:30", "2026-12-17T10:30:00", "yesterday", "2026-13-40"]) {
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
