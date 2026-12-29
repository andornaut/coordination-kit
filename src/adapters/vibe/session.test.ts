import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  vibeClears,
  vibeConversation,
  vibeExists,
  vibeLostFolder,
  vibeRunning,
} from "./session.ts";

const id = (n: number) => `00000000-0000-4000-8000-0000000000${n}`;

/** A home where Vibe saved each conversation of `metas`, with the text of its `meta.json`. */
function home(metas: Record<string, string>): NodeJS.ProcessEnv {
  const base = mkdtempSync(join(tmpdir(), "ck-vibe-"));
  for (const [conversation, meta] of Object.entries(metas)) {
    const directory = join(base, ".vibe", "logs", "session", "unified", conversation);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "meta.json"), meta);
  }
  return { HOME: base };
}

const cleared = (into: unknown) => JSON.stringify({ cleared_into: into });

describe("Vibe conversations", () => {
  it("reads the one conversation that a command line opens", () => {
    expect(vibeConversation(["vibe", "--session-id", id(11)])).toBe(id(11));
    expect(vibeConversation(["vibe", `--resume=${id(12)}`])).toBe(id(12));
    for (const args of [[], ["--resume"], ["--session-id", id(11), "--resume", id(12)]]) {
      expect(vibeConversation(["vibe", ...args])).toBeNull();
    }
  });

  it("runs a conversation while the process that opened it lives", async () => {
    // The name of the file that is run is the name of the process.
    const program = join(mkdtempSync(join(tmpdir(), "ck-vibe-rs-")), "vibe-rs");
    symlinkSync("/bin/sh", program);
    const args = ["-c", "echo ready; read _", "vibe", "--session-id", id(13)];
    const child = spawn(program, args, { stdio: ["pipe", "pipe", "inherit"] });
    await once(child.stdout, "data");
    expect([vibeRunning(id(13)), vibeRunning(id(14))]).toEqual([true, false]);
    child.stdin.end();
    await once(child, "exit");
    expect(vibeRunning(id(13))).toBe(false);
  });

  it("exists once Vibe has saved it, under VIBE_HOME when that is set", () => {
    const env = home({ [id(11)]: "{}" });
    expect([vibeExists(env, id(11)), vibeExists(env, id(12))]).toEqual([true, false]);
    expect(vibeExists({ ...env, VIBE_HOME: join(env.HOME!, ".vibe") }, id(11))).toBe(true);
    expect(vibeExists({ ...env, VIBE_HOME: join(env.HOME!, "none") }, id(11))).toBe(false);
    expect(vibeExists({}, id(11))).toBeNull();
  });

  it("is unknown, not missing, when its folder cannot be read", () => {
    const env = home({ [id(11)]: "{}" });
    const folder = join(env.HOME!, ".vibe", "logs", "session", "unified", id(11));
    chmodSync(folder, 0);
    try {
      expect(vibeExists(env, id(11))).toBeNull();
    } finally {
      chmodSync(folder, 0o700);
    }
  });

  it("names the folder that Vibe works in only when it no longer exists", () => {
    const works = (folder: unknown) =>
      home({ [id(11)]: JSON.stringify({ environment: { working_directory: folder } }) });
    expect(vibeLostFolder(works("/none/one"), id(11))).toBe("/none/one");
    for (const env of [works(tmpdir()), works(null), home({ [id(11)]: "{}" }), home({}), {}]) {
      expect(vibeLostFolder(env, id(11))).toBeNull();
    }
  });

  it("follows each /clear to the last conversation, saved or not, and stops at a loop", () => {
    const env = home({ [id(11)]: cleared(id(12)), [id(12)]: cleared(id(13)) });
    expect(vibeClears(env, id(11))).toEqual([id(12), id(13)]);
    expect(
      vibeClears(home({ [id(11)]: cleared(id(12)), [id(12)]: cleared(id(11)) }), id(11)),
    ).toEqual([id(12)]);
    for (const meta of [cleared(null), cleared("../x"), "[]", "{"]) {
      expect(vibeClears(home({ [id(11)]: meta }), id(11))).toEqual([]);
    }
    expect(vibeClears({}, id(11))).toEqual([]);
  });
});
