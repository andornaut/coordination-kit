import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { piMoved } from "./session.ts";

const ID = "00000000-0000-4000-8000-000000000011";

/** A home with the folders `one` and `two`, and a way to save a copy of the conversation in Pi. */
function setup() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ck-pi-")));
  const folder = (name: string) => join(home, name);
  const sessions = folder(".pi/agent/sessions");
  mkdirSync(folder("two"), { recursive: true });
  const save = (name: string, time: number, directory = join(sessions, `--${name}--`)) => {
    mkdirSync(directory, { recursive: true });
    const file = join(directory, `2026-12-29T00-00-0${time}-000Z_${ID}.jsonl`);
    writeFileSync(file, `${JSON.stringify({ type: "session", id: ID, cwd: folder(name) })}\n{}\n`);
    utimesSync(file, time, time);
    return file;
  };
  return { env: { HOME: home }, folder, save };
}

describe("a Pi conversation", () => {
  it("is copied from the newest file of another folder, and not when the folder has it", () => {
    const { env, folder, save } = setup();
    expect(piMoved(env, ID, folder("two"))).toBeNull();
    save("zero", 1);
    const newest = save("one", 2);
    expect(piMoved(env, ID, folder("two"))).toBe(newest);
    save("two", 3);
    expect(piMoved(env, ID, folder("two"))).toBeNull();
  });

  it("is not opened from an older copy after its folder got an earlier name back", () => {
    const { env, folder, save } = setup();
    const older = save("two", 1);
    const newest = save("one", 2);
    // The folder of a copied workspace exists, and each goes on with its own conversation.
    mkdirSync(folder("one"));
    expect(piMoved(env, ID, folder("two"))).toBeNull();
    rmSync(folder("one"), { recursive: true });
    expect(() => piMoved(env, ID, folder("two"))).toThrow(
      new RegExp(
        `an older copy of the conversation, ${older}, .* newest copy is ${newest}\\.`,
        "u",
      ),
    );
  });

  it("is found in the session directory that Pi is configured with", () => {
    const { env, folder, save } = setup();
    const file = save("one", 1, folder("kept"));
    const settings = (directory: string, sessionDir: string) => {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "settings.json"), JSON.stringify({ sessionDir }));
    };
    const moved = (more = {}) => piMoved({ ...env, ...more }, ID, folder("two"));
    expect(moved()).toBeNull();
    expect(moved({ PI_CODING_AGENT_SESSION_DIR: folder("kept") })).toBe(file);
    settings(folder(".pi/agent"), "~/kept");
    expect(moved()).toBe(file);
    settings(folder("two/.pi"), "../none");
    expect(moved()).toBeNull();
  });
});
