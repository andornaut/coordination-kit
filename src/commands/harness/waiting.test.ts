import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { scratchDirectory } from "../../core/testFixtures.ts";
import { askWaitingSenders } from "./waiting.ts";

const SESSION = { address: "sample/main", name: "sample-main" };

/** Ask a CLI whose whole program is `script`. */
function ask(script: string, signal = new AbortController().signal) {
  const root = scratchDirectory("coordination-kit-waiting-");
  const entry = join(root, "cli.mjs");
  writeFileSync(entry, script);
  const env = { ...process.env, COORDINATION_KIT_WAKE_STATE: "{}" };
  const io = { cwd: "/", entry, env, err: () => undefined, out: () => undefined };
  return { asked: askWaitingSenders(io, root, SESSION, signal), root };
}

it("reads the senders a child prints, without its stderr or the server's input and state", async () => {
  const { asked, root } = ask(`
    process.stdin.resume().on("end", () => {
      console.error("noise");
      const { COORDINATION_KIT_WAKE_STATE: state = "no state" } = process.env;
      console.log(JSON.stringify([...process.argv.slice(2), state]));
    });
  `);
  expect(await asked).toEqual([
    "--root",
    root,
    "waiting-senders",
    "sample/main",
    "sample-main",
    "no state",
  ]);
});

it("rejects when the child fails, prints something else or too much, or is ended", async () => {
  await expect(ask('console.log("[]"); process.exitCode = 1;').asked).rejects.toThrow();
  await expect(ask('console.log("[1]");').asked).rejects.toThrow("list of senders");
  await expect(ask('console.log("x".repeat(2 ** 21));').asked).rejects.toThrow("maxBuffer");
  const ending = new AbortController();
  const { asked } = ask("setInterval(() => {}, 1000);", ending.signal);
  ending.abort();
  await expect(asked).rejects.toThrow("aborted");
});
