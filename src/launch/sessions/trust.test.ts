import assert from "node:assert/strict";
import { PassThrough } from "node:stream";

import { test } from "vitest";

import { terminalQuestion } from "./trust.ts";

const stream = (isTTY: boolean) => Object.assign(new PassThrough(), { isTTY }) as any;

test("a question needs a terminal on both sides, and the end of the input is no answer", async () => {
  assert.equal(terminalQuestion(stream(false), stream(true)), undefined);
  assert.equal(terminalQuestion(stream(true), stream(false)), undefined);
  for (const [input, answer] of [
    ["y\n", "y"],
    ["", ""],
  ]) {
    const [stdin, stderr] = [stream(true), stream(true)];
    const reply = terminalQuestion(stdin, stderr)!("Trust /ada? ");
    stdin.end(input);
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await reply, answer);
    // Retain the sized read for the historical Node 24 case; Node 26.15.1 is supported now.
    assert.match(String(stderr.read(stderr.readableLength)), /Trust \/ada\? /);
  }
});
