import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../cli.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE } from "../core/cli/io.ts";
import { makeFixture } from "../core/testFixtures.ts";
import { StoreError } from "../store/types.ts";
import { Usage, verbFamily } from "./args.ts";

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
    ["store", ["hold", "list", "--state", "active"], EXIT_OK, "hold list"],
    ["work", ["work", "start", "ck-0001", "--parent", "a"], EXIT_INVALID, "work start"],
    ["graph", ["graph", "show", "ck-0001", "--depth", "1"], EXIT_INVALID, "graph show"],
  ] as const)(
    "refuses a repeated option for the %s family",
    async (family, argv, once, command) => {
      const { root } = makeFixture();
      const [option, value] = argv.slice(-2) as [string, string];
      expect((await run({}, root, ...argv)).code).toBe(once);
      expect(await run({}, root, ...argv, option, value)).toEqual({
        code: EXIT_USAGE,
        err:
          `coordination-kit: invalid_${family}_options (${command})\n` +
          `Hint: Give ${option} only once. Run coordination-kit ${command} --help for accepted syntax.\n`,
        out: "",
      });
    },
  );

  it("refuses a repeated boolean flag before the verb runs", async () => {
    const { root } = makeFixture();
    expect(await run({}, root, "store", "prune", "--apply", "--apply")).toEqual({
      code: EXIT_USAGE,
      err:
        "coordination-kit: invalid_store_options (store prune)\n" +
        "Hint: Give --apply only once. Run coordination-kit store prune --help for accepted syntax.\n",
      out: "",
    });
  });

  it.each([
    ["msg close", ["msg", "close", " "], "Supply a nonblank positional argument."],
    ["hold list", ["hold", "list", "--state", ""], "Give --state a nonblank value."],
  ] as const)("refuses a blank argument to %s", async (command, argv, hint) => {
    const { root } = makeFixture();
    expect(await run({}, root, ...argv)).toEqual({
      code: EXIT_USAGE,
      err:
        `coordination-kit: invalid_store_options (${command})\n` +
        `Hint: ${hint} Run coordination-kit ${command} --help for accepted syntax.\n`,
      out: "",
    });
  });

  it.each([
    [["--DO_NOT_PRINT"], "Use only the options listed for this command."],
    [["a", "/DO_NOT_PRINT"], "Use the number of arguments shown in the command syntax."],
    [["--state"], "Check which options take values and supply the required values."],
  ] as const)("guides recovery from malformed arguments %j", async (args, hint) => {
    const { root } = makeFixture();
    expect(await run({}, root, "hold", "list", ...args)).toEqual({
      code: EXIT_USAGE,
      err:
        "coordination-kit: invalid_store_options (hold list)\n" +
        `Hint: ${hint} Run coordination-kit hold list --help for accepted syntax.\n`,
      out: "",
    });
  });

  it("names a required registered option without rendering supplied values", async () => {
    const { root } = makeFixture();
    expect(await run({}, root, "msg", "send", "--body", "DO_NOT_PRINT")).toEqual({
      code: EXIT_USAGE,
      err:
        "coordination-kit: invalid_store_options (msg send)\n" +
        "Hint: Supply --to. Run coordination-kit msg send --help for accepted syntax.\n",
      out: "",
    });
  });

  it.each(["store", "work", "graph"] as const)(
    "prints the %s family's codes: its fallback, a store refusal and a refusal's reason",
    async (family) => {
      const failing = (error: Error) =>
        verbFamily(family, () => ({}))("x run", {}, () => {
          throw error;
        });
      const reasoned = Object.assign(new StoreError("session-held", "phase held"), {
        reason: "phase held",
      });
      const cases = [
        [new Error("not a store refusal"), `${family}_operation_failed`],
        [new StoreError("not-owner"), "not-owner"],
        [reasoned, "session-held: phase held"],
        [
          new Usage("DO_NOT_PRINT", { kind: "missing", name: "DO_NOT_PRINT" }),
          `invalid_${family}_options (x run)\nHint: Run coordination-kit x run --help for accepted syntax.`,
        ],
      ] as const;
      for (const [error, printed] of cases) {
        const output = { err: "", out: "" };
        const io = {
          cwd: "/",
          env: {},
          err: (text: string) => (output.err += text),
          out: (text: string) => (output.out += text),
        };
        // eslint-disable-next-line no-await-in-loop
        const code = await failing(error)(io, "/", []);
        expect({ code, ...output }).toEqual({
          code: error instanceof Usage ? EXIT_USAGE : EXIT_INVALID,
          err: `coordination-kit: ${printed}\n`,
          out: "",
        });
      }
    },
  );

  it("prints the store fallback code when the coordinator layout cannot load", async () => {
    // The root holds no config.json, so loading its layout fails outside the store.
    const missing = join(makeFixture().base, "missing");
    expect(await run({}, missing, "hold", "list")).toEqual({
      code: EXIT_INVALID,
      err: "coordination-kit: store_operation_failed\n",
      out: "",
    });
  });
});
