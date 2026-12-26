import assert from "node:assert/strict";

import { test } from "vitest";

import { confirmChannelPrompts } from "./claude-start.ts";
import { CHANNELS_DIALOG } from "./testing/fake-claude.ts";
import type { Tmux } from "./types.ts";

function fakeClock() {
  let now = 0;
  return { now: () => now, sleep: async (ms: number) => void (now += ms) };
}

test("channel confirmation sends one Enter and never answers other prompts", async () => {
  const sent: string[][] = [];
  const screens: Record<string, string[]> = {
    "%1": [CHANNELS_DIALOG, CHANNELS_DIALOG, "Welcome back"],
    "%2": ["Do you trust the files in this folder?\n❯ 1. Yes"],
    "%3": ["loading"],
  };
  const tmux = ((args: string[]) => {
    if (args[0] === "send-keys") {
      return void sent.push(args);
    }
    const queue = screens[String(args.at(-1))]!;
    return queue.length > 1 ? queue.shift() : queue[0];
  }) as Tmux;
  const results = await confirmChannelPrompts({ tmux, ...fakeClock() }, 5000, [
    { name: "a", pane: "%1" },
    { name: "b", pane: "%2" },
    { name: "c", pane: "%3" },
  ]);
  assert.deepEqual(sent, [["send-keys", "-t", "%1", "Enter"]]);
  const byName = Object.fromEntries(results.map((r) => [r.name, r]));
  assert.deepEqual([byName.a?.done, byName.a?.blocked], [true, undefined]);
  assert.match(String(byName.b?.blocked), /Directory-trust/);
  assert.match(String(byName.c?.blocked), /not observed/);
});
