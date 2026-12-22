import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { claudeProjectsDir, clearChain } from "./lineage.ts";

const OLD = "00000000-0000-4000-8000-0000000000a1";
const NEW = "00000000-0000-4000-8000-0000000000a2";
/** The most transcript bytes read for the header. */
const HEADER_LIMIT = 64 * 1024;

type Entry = { type: string; id: string; via: string };

function derived(sessionId: string, ...sessions: Entry[]): Record<string, unknown> {
  return { sessionId, sessions, type: "derived-from", v: 1 };
}

const clear: Entry = { id: OLD, type: "claude_code_session", via: "clear" };
const user = { message: { content: "hello", role: "user" }, type: "user" };

/** A projects directory holding `lines` as NEW's transcript in one project. */
function projects(lines: readonly (string | Record<string, unknown>)[]): string {
  const dir = mkdtempSync(join(tmpdir(), "ck-lineage-"));
  mkdirSync(join(dir, "project-a"));
  writeFileSync(
    join(dir, "project-a", `${NEW}.jsonl`),
    lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n"),
  );
  return dir;
}

describe("clearChain", () => {
  const MID = "00000000-0000-4000-8000-0000000000a3";
  const FIRST = "00000000-0000-4000-8000-0000000000a4";
  const step = (id: string, via = "clear"): Entry => ({ id, type: "claude_code_session", via });
  const knows = (id: string) => (conversation: string) => conversation === id;

  it.each<[string, readonly (string | Record<string, unknown>)[], string, string[] | null]>([
    ["one clear", [derived(NEW, clear), user], OLD, [OLD]],
    ["a header that ends the file", [derived(NEW, clear)], OLD, [OLD]],
    ["two clears, nearest first", [derived(NEW, step(MID), clear), user], OLD, [OLD, MID]],
    ["two clears to the nearer one", [derived(NEW, step(MID), clear), user], MID, [MID]],
    [
      "a clear followed by a resume entry",
      [derived(NEW, clear, step(NEW, "resume")), user],
      OLD,
      [OLD],
    ],
    [
      "a compact entry before a known one",
      [derived(NEW, step(MID), step(MID, "compact"), clear), user],
      OLD,
      null,
    ],
    [
      "an invalid entry in the middle",
      [derived(NEW, step(MID), step("not-a-uuid"), clear), user],
      OLD,
      null,
    ],
    [
      "unparsable lines and unknown types",
      ["{not json", { type: "summary" }, derived(NEW, clear), user],
      OLD,
      [OLD],
    ],
    ["via fork", [derived(NEW, step(OLD, "fork")), user], OLD, null],
    ["another session type", [derived(NEW, { ...clear, type: "codex_thread" }), user], OLD, null],
    ["the caller as its own predecessor", [derived(NEW, step(NEW), clear), user], OLD, null],
    ["a repeated entry", [derived(NEW, step(MID), step(MID), clear), user], OLD, null],
    ["a record for another session", [derived(OLD, clear), user], OLD, null],
    ["two derived-from records", [derived(NEW, clear), derived(NEW, clear), user], OLD, null],
    ["a record after the first user record", [user, derived(NEW, clear)], OLD, null],
    [
      "a record after the first assistant record",
      [{ type: "assistant" }, derived(NEW, clear)],
      OLD,
      null,
    ],
    [
      "a long transcript after a short header",
      [derived(NEW, clear), user, { pad: "x".repeat(HEADER_LIMIT) }],
      OLD,
      [OLD],
    ],
    ["no derived-from record", [user], OLD, null],
    [
      "a header longer than the limit",
      [{ pad: "x".repeat(HEADER_LIMIT), type: "summary" }, derived(NEW, clear), user],
      OLD,
      null,
    ],
  ])("reads %s", (_, lines, known, expected) => {
    expect(clearChain(projects(lines), NEW, knows(known), 16)).toEqual(expected);
  });

  /** NEW's transcript lists `records[NEW]`; each other ID's lists its own entries. */
  function chained(records: Record<string, string[]>, after: Entry[] = []): string {
    const dir = projects([derived(NEW, ...records[NEW]!.map((id) => step(id)), ...after), user]);
    for (const [id, from] of Object.entries(records).filter(([id]) => id !== NEW)) {
      writeFileSync(
        join(dir, "project-a", `${id}.jsonl`),
        [derived(id, ...from.map((each) => step(each))), user]
          .map((line) => JSON.stringify(line))
          .join("\n"),
      );
    }
    return dir;
  }

  it.each<[string, Record<string, string[]>, string, string[] | null]>([
    ["one record per transcript over two clears", { [MID]: [OLD], [NEW]: [MID] }, OLD, [OLD, MID]],
    [
      "one record per transcript over three clears",
      { [FIRST]: [OLD], [MID]: [FIRST], [NEW]: [MID] },
      OLD,
      [OLD, FIRST, MID],
    ],
    [
      "a whole chain, then the last one's own record",
      { [FIRST]: [OLD], [NEW]: [MID, FIRST] },
      OLD,
      [OLD, FIRST, MID],
    ],
    [
      "a known conversation inside a whole chain",
      { [FIRST]: [OLD], [NEW]: [MID, FIRST] },
      MID,
      [MID],
    ],
    [
      "a record that lists a known conversation again",
      { [FIRST]: [OLD], [NEW]: [MID, FIRST, OLD] },
      OLD,
      [OLD, FIRST, MID],
    ],
    ["a cycle across records", { [FIRST]: [MID], [MID]: [FIRST], [NEW]: [MID] }, OLD, null],
    ["a record back to the caller", { [MID]: [NEW], [NEW]: [MID] }, OLD, null],
  ])("follows %s", (_, records, known, expected) => {
    expect(clearChain(chained(records), NEW, knows(known), 16)).toEqual(expected);
  });

  it("does not walk past a record that a resume entry ends", () => {
    const dir = chained({ [MID]: [OLD], [NEW]: [MID] }, [step(NEW, "resume")]);
    expect(clearChain(dir, NEW, knows(OLD), 16)).toBeNull();
    expect(clearChain(dir, NEW, knows(MID), 16)).toEqual([MID]);
  });

  it("reads at most `depth` conversations across records", () => {
    const one = projects([derived(NEW, step(FIRST), step(MID), clear), user]);
    expect(clearChain(one, NEW, knows(OLD), 3)).toEqual([OLD, MID, FIRST]);
    expect(clearChain(one, NEW, knows(OLD), 2)).toBeNull();
    const across = chained({ [FIRST]: [OLD], [MID]: [FIRST], [NEW]: [MID] });
    expect(clearChain(across, NEW, knows(OLD), 3)).toEqual([OLD, FIRST, MID]);
    expect(clearChain(across, NEW, knows(OLD), 2)).toBeNull();
  });

  it("requires exactly one transcript for the ID", () => {
    const dir = projects([derived(NEW, clear), user]);
    expect(clearChain(join(dir, "absent"), NEW, knows(OLD), 16)).toBeNull();
    expect(clearChain(dir, OLD, knows(OLD), 16)).toBeNull();
    mkdirSync(join(dir, "project-b"));
    writeFileSync(join(dir, "project-b", `${NEW}.jsonl`), JSON.stringify(derived(NEW, clear)));
    expect(clearChain(dir, NEW, knows(OLD), 16)).toBeNull();
  });
});

describe("claudeProjectsDir", () => {
  it.each<[NodeJS.ProcessEnv, string | null]>([
    [{ CLAUDE_CONFIG_DIR: "/config", HOME: "/synthetic/home" }, "/config/projects"],
    [{ HOME: "/synthetic/home" }, "/synthetic/home/.claude/projects"],
    [{ CLAUDE_CONFIG_DIR: "", HOME: "/synthetic/home" }, "/synthetic/home/.claude/projects"],
    [{ CLAUDE_CONFIG_DIR: "config", HOME: "/synthetic/home" }, null],
    [{ HOME: "synthetic/home" }, null],
    [{}, null],
  ])("resolves %j", (env, expected) => {
    expect(claudeProjectsDir(env)).toBe(expected);
  });
});
