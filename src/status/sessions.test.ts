import { describe, expect, it } from "vitest";

import type { Harness } from "../registry/schema.ts";
import type { RunState } from "../store/sessions/running.ts";
import { type StatusSession, statusSessions } from "./sessions.ts";

const session = (harness: Harness) => ({
  conversation: "00000000-0000-4000-8000-0000000000c1",
  address: "ada",
  harness,
  lead: true,
  name: "ada",
});

function state(harness: Harness, seen: Partial<StatusSession> | null, run?: RunState) {
  const facts = session(harness);
  const observed = seen === null ? [] : [{ ...facts, state: "stopped" as const, ...seen }];
  const [found] = statusSessions(
    [facts],
    observed,
    new Map(run === undefined ? [] : [["ada", run]]),
  );
  return found!;
}

describe("the state of a session", () => {
  it("is what its pane shows when that proves it", () => {
    expect(state("claude", { pane: "%1", state: "live" }, false)).toMatchObject({
      pane: "%1",
      state: "live",
    });
    const blocked = { reason: "A prompt waits", state: "blocked" } as const;
    expect(state("codex", blocked, true)).toMatchObject(blocked);
  });

  it.each([
    ["claude", true, "live", /in no tmux pane/u],
    ["claude", false, "stopped", undefined],
    ["claude", "assumed", "unknown", /without a connection to the wake service/u],
    ["vibe", true, "live", /in no tmux pane/u],
    ["codex", true, "unknown", /app server has its conversation loaded/u],
    ["codex", null, "unknown", /control socket does not answer/u],
    ["codex", false, "stopped", undefined],
    ["claude", undefined, "unknown", /could not be checked/u],
  ] as const)("without a pane of %s that runs: %s, is %s", (harness, run, expected, reason) => {
    for (const seen of [null, {}]) {
      const found = state(harness, seen, run);
      expect(found.state).toBe(expected);
      expect(found.reason).toEqual(
        reason === undefined ? undefined : expect.stringMatching(reason),
      );
    }
  });

  it("is stopped when its own pane shows that it ended, unless it runs elsewhere", () => {
    const seen = { pane: "%1" };
    for (const [harness, run] of [
      ["claude", "assumed"],
      ["claude", undefined],
      ["codex", true],
      ["codex", null],
    ] as const) {
      expect(state(harness, seen, run)).toEqual({
        ...session(harness),
        pane: "%1",
        state: "stopped",
      });
    }
    expect(state("claude", seen, true).state).toBe("live");
  });

  it("without readable panes is what the other evidence proves, else unknown for that reason", () => {
    const seen = { reason: "tmux does not answer", state: "unknown" } as const;
    expect(state("claude", seen, true).state).toBe("live");
    expect(state("claude", seen, false).state).toBe("stopped");
    expect(state("claude", seen, "assumed")).toMatchObject(seen);
  });

  it("is what its server says on Pi Roam, and unknown without an answer", () => {
    expect(state("pi-roam", {}, true).state).toBe("stopped");
    expect(state("pi-roam", { state: "unknown" }, false).state).toBe("unknown");
    expect(state("pi-roam", null).state).toBe("unknown");
  });
});
