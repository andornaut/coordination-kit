import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { command } from "../../core/cli/command.ts";
import { claudeFixture } from "../claude/testFixture.ts";
import {
  isWakeText,
  readWakeFile,
  wakeFilePath,
  wakeServerPath,
  wakeText,
  WakeWatcher,
  writeWakeFile,
} from "./wakeFile.ts";
import { wakeServerLive } from "./wakeServer.ts";

const WAKE = { count: 2, session: "game-coordinator" };
const SESSION = WAKE.session;

/** A watcher for whose session messages always wait. */
const watch = (locate: () => string) =>
  new WakeWatcher(locate, undefined, () => Promise.resolve(["a"]));

/** What the watcher announces over enough polls to finish its checks, or undefined. */
async function announced(watcher: WakeWatcher) {
  for (let polls = 0; polls < 4; polls++) {
    const wake = watcher.poll();
    if (wake !== undefined) {
      return wake;
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
  return undefined;
}

describe("wake files", () => {
  it("is keyed by session under .coordination-kit/wake/ and advances seq", async () => {
    const { layout } = claudeFixture();
    const path = wakeFilePath(layout, SESSION);
    expect(path).toBe(join(layout.varDir, "wake", "game-coordinator.json"));
    expect(wakeServerPath(layout, "archie-tech")).toBe(
      join(layout.varDir, "wake", "archie-tech.server.json"),
    );
    expect(existsSync(path)).toBe(false);
    expect(readWakeFile(path)).toBe("absent");
    expect(writeWakeFile(layout, WAKE)).toBe(1);
    expect(writeWakeFile(layout, { ...WAKE, count: 3 })).toBe(2);
    expect(await announced(watch(() => path))).toEqual({
      count: 3,
      session: "game-coordinator",
      seq: 2,
    });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      count: 3,
      schema: 2,
      seq: 2,
      session: "game-coordinator",
    });
    // The notice names the exact command, quoted for a shell, and no session: the listing
    // identifies the caller.
    const notice = wakeText(command("/opt/my kit/cli.js", "/srv/ws", "msg list"));
    expect(notice).toBe(
      "Coordination Kit notice: run `node '/opt/my kit/cli.js' --root /srv/ws msg list`, act on " +
        "requests within your authority and ask the user only for their decisions.",
    );
    expect(isWakeText(notice)).toBe(true);
    expect(isWakeText(notice.replace("msg list", "msg send"))).toBe(false);
    // It counts the waiting messages and names up to three of their senders.
    const from = (...senders: string[]) => wakeText("ck msg list", senders).split(" Run `")[0];
    expect(from("a")).toBe("Coordination Kit notice: 1 message from a.");
    expect(from("a", "b/c", "a")).toBe("Coordination Kit notice: 3 messages from a and b/c.");
    expect(from("a", "b", "c", "d", "e")).toBe(
      "Coordination Kit notice: 5 messages from a, b, c and 2 others.",
    );
    const named = wakeText("ck msg list", ["a", "b/c"]);
    expect(isWakeText(named)).toBe(true);
    expect(isWakeText(named.replace("2 messages", "Messages"))).toBe(false);
  });

  it("refuses an invalid wake and a torn file whose seq is unknown", async () => {
    const { layout } = claudeFixture();
    expect(() => writeWakeFile(layout, { count: 0, session: "game-coordinator" })).toThrow();
    expect(() => writeWakeFile(layout, { count: 1, session: "../x" })).toThrow();
    expect(() => wakeFilePath(layout, "../x")).toThrow();
    const path = wakeFilePath(layout, SESSION);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '{"schema":2,"seq":');
    expect(await announced(watch(() => path))).toBeUndefined();
    expect(() => writeWakeFile(layout, WAKE)).toThrow(/unreadable/);
    for (const value of [
      { count: 1, schema: 2, seq: 0, session: "game-coordinator" },
      { count: 1, schema: 1, seq: 1, session: "game-coordinator" },
      { count: 1, extra: true, schema: 2, seq: 1, session: "game-coordinator" },
      { count: 1.5, schema: 2, seq: 1, session: "game-coordinator" },
    ]) {
      writeFileSync(path, JSON.stringify(value));
      // eslint-disable-next-line no-await-in-loop
      expect(await announced(watch(() => path)), JSON.stringify(value)).toBeUndefined();
      expect(() => writeWakeFile(layout, WAKE), JSON.stringify(value)).toThrow(/unreadable/);
    }
  });

  it.each(["final component", "dangling parent"] as const)(
    "treats a dangling %s as invalid and refuses to write it",
    (kind) => {
      const { layout } = claudeFixture();
      const path = wakeFilePath(layout, SESSION);
      const directory = dirname(path);
      const target = join(layout.root, "missing-wake-target");
      const link = kind === "final component" ? path : directory;
      mkdirSync(directory, { recursive: true });
      if (kind === "dangling parent") {
        rmSync(directory, { recursive: true });
      }
      symlinkSync(target, link);
      expect(readWakeFile(path)).toBe("invalid");
      expect(() => writeWakeFile(layout, WAKE)).toThrow();
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(existsSync(target)).toBe(false);
    },
  );

  it("does not reset the sequence when the wake file is a dangling link", () => {
    const { layout } = claudeFixture();
    const path = wakeFilePath(layout, SESSION);
    expect(writeWakeFile(layout, WAKE)).toBe(1);
    expect(writeWakeFile(layout, WAKE)).toBe(2);
    const target = join(layout.root, "missing-wake-target");
    rmSync(path);
    symlinkSync(target, path);
    expect(() => writeWakeFile(layout, WAKE)).toThrow(/unreadable/);
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    expect(existsSync(target)).toBe(false);
  });

  it("returns null for a dangling wake-server status link", () => {
    const { layout } = claudeFixture();
    const path = wakeServerPath(layout, SESSION);
    const target = join(layout.root, "missing-wake-server-target");
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(target, path);
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    expect(existsSync(target)).toBe(false);
    expect(wakeServerLive(layout, SESSION)).toBeNull();
  });
});

describe("WakeWatcher", () => {
  it("announces each seq increase once, coalescing increases between polls", async () => {
    const { layout } = claudeFixture();
    const path = wakeFilePath(layout, SESSION);
    let senders: string[] = [];
    const watcher = new WakeWatcher(
      () => path,
      undefined,
      () => Promise.resolve(senders),
    );
    expect(existsSync(path)).toBe(false);
    expect(await announced(watcher)).toBeUndefined();
    senders = ["a"];
    writeWakeFile(layout, WAKE);
    expect(await announced(watcher)).toEqual({ ...WAKE, seq: 1 });
    expect(await announced(watcher)).toBeUndefined();
    writeWakeFile(layout, WAKE);
    writeWakeFile(layout, { ...WAKE, count: 5 });
    expect(await announced(watcher)).toEqual({ count: 5, session: "game-coordinator", seq: 3 });
    expect(await announced(watcher)).toBeUndefined();
  });

  it("asks at each start whether messages wait, also without a file, and announces once", async () => {
    const { layout } = claudeFixture();
    const path = wakeFilePath(layout, SESSION);
    let answer!: (senders: string[]) => void;
    const ask = () =>
      new Promise<string[]>((resolve) => {
        answer = resolve;
      });
    const watcher = new WakeWatcher(() => path, undefined, ask);
    expect(watcher.poll()).toBeUndefined();
    answer(["a"]);
    await vi.waitFor(() => expect(watcher.seen).toBe(-1));
    expect(watcher.poll()).toEqual({ count: 0, seq: 0, session: SESSION });
    expect(watcher.poll()).toBeUndefined();
    expect(writeWakeFile(layout, WAKE)).toBe(1);
    expect(watcher.poll()).toBeUndefined();
    answer(["a"]);
    await vi.waitFor(() => expect(watcher.poll()).toMatchObject({ seq: 1 }));
    // A restart asks again; a wake written while it asks is checked for its own
    // senders and is the one announcement.
    rmSync(path);
    watcher.restart();
    expect(watcher.poll()).toBeUndefined();
    writeWakeFile(layout, WAKE);
    expect(watcher.poll()).toBeUndefined();
    answer(["a"]);
    await vi.waitFor(() => expect(watcher.seen).toBe(-1));
    expect(watcher.poll()).toBeUndefined();
    answer(["a", "b"]);
    await vi.waitFor(() => expect(watcher.seen).toBe(0));
    const announce = vi.fn(() => true);
    expect(watcher.poll(announce)).toMatchObject({ seq: 1 });
    expect(announce).toHaveBeenCalledWith(expect.anything(), ["a", "b"]);
    expect(watcher.poll()).toBeUndefined();
    // The answer of an earlier start sets nothing, and no message waiting announces nothing.
    watcher.restart();
    expect(watcher.poll()).toBeUndefined();
    const earlier = answer;
    watcher.restart();
    expect(watcher.poll()).toBeUndefined();
    earlier(["a"]);
    answer([]);
    await vi.waitFor(() => expect(watcher.seen).toBe(1));
    expect(watcher.poll()).toBeUndefined();
  });

  it("announces no old wake again when its file was absent for a moment", async () => {
    const { layout } = claudeFixture();
    const path = wakeFilePath(layout, SESSION);
    const watcher = watch(() => path);
    writeWakeFile(layout, WAKE);
    writeWakeFile(layout, WAKE);
    expect(await announced(watcher)).toMatchObject({ seq: 2 });
    const contents = readFileSync(path, "utf8");
    rmSync(path);
    expect(await announced(watcher)).toBeUndefined();
    writeFileSync(path, contents);
    expect(await announced(watcher)).toBeUndefined();
    writeWakeFile(layout, WAKE);
    expect(await announced(watcher)).toMatchObject({ seq: 3 });
    // A new session's file, after a removal and a join, starts again at seq 1.
    rmSync(path);
    watcher.restart();
    writeWakeFile(layout, WAKE);
    expect(await announced(watcher)).toMatchObject({ seq: 1 });
  });

  it("announces a wake present at startup once and never announces a lower seq", async () => {
    const { layout } = claudeFixture();
    const path = wakeFilePath(layout, SESSION);
    writeWakeFile(layout, WAKE);
    writeWakeFile(layout, WAKE);
    const watcher = watch(() => path);
    expect(await announced(watcher)).toEqual({ ...WAKE, seq: 2 });
    expect(await announced(watcher)).toBeUndefined();
    writeFileSync(
      path,
      JSON.stringify({ count: 1, schema: 2, seq: 1, session: "game-coordinator" }),
    );
    expect(await announced(watcher)).toBeUndefined();
    writeFileSync(
      path,
      JSON.stringify({ count: 1, schema: 2, seq: 2, session: "game-coordinator" }),
    );
    expect(await announced(watcher)).toBeUndefined();
    writeFileSync(
      path,
      JSON.stringify({ count: 1, schema: 2, seq: 3, session: "game-coordinator" }),
    );
    expect(await announced(watcher)).toMatchObject({ seq: 3 });
  });

  it("announces a wake present at startup only while messages wait", async () => {
    const { layout } = claudeFixture();
    const path = wakeFilePath(layout, SESSION);
    writeWakeFile(layout, WAKE);
    const settled = async (watcher: WakeWatcher) => {
      expect(watcher.poll()).toBeUndefined();
      await vi.waitFor(() => expect(watcher.seen).not.toBeUndefined());
    };
    const read = new WakeWatcher(
      () => path,
      undefined,
      () => Promise.resolve([]),
    );
    await settled(read);
    expect(read.poll()).toBeUndefined();
    const waiting = new WakeWatcher(
      () => path,
      undefined,
      () => Promise.resolve(["a"]),
    );
    await settled(waiting);
    expect(waiting.poll()).toMatchObject({ seq: 1 });
    const failed = new WakeWatcher(
      () => path,
      undefined,
      () => Promise.reject(new Error("no")),
    );
    await settled(failed);
    expect(failed.poll()).toMatchObject({ seq: 1 });
  });

  it("announces a wake written while it checks for waiting messages", async () => {
    const { layout } = claudeFixture();
    const path = wakeFilePath(layout, SESSION);
    writeWakeFile(layout, WAKE);
    let answer: (senders: string[]) => void = () => undefined;
    const watcher = new WakeWatcher(
      () => path,
      undefined,
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    expect(watcher.poll()).toBeUndefined();
    writeWakeFile(layout, WAKE);
    // Polls during the check announce nothing.
    expect(watcher.poll()).toBeUndefined();
    answer([]);
    await vi.waitFor(() => expect(watcher.seen).toBe(1));
    // The later wake is checked too, and announces nothing once its messages were read.
    expect(watcher.poll()).toBeUndefined();
    answer(["a"]);
    await vi.waitFor(() => expect(watcher.poll()).toMatchObject({ seq: 2 }));
    writeWakeFile(layout, WAKE);
    expect(watcher.poll()).toBeUndefined();
    answer([]);
    await vi.waitFor(() => expect(watcher.seen).toBe(3));
    expect(watcher.poll()).toBeUndefined();
  });

  it("survives a missing, torn or unlocatable file", async () => {
    const { layout } = claudeFixture();
    const path = wakeFilePath(layout, SESSION);
    let locatable = false;
    const watcher = watch(() => {
      if (!locatable) {
        throw new Error("protocol selection unavailable");
      }
      return path;
    });
    expect(await announced(watcher)).toBeUndefined();
    locatable = true;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{");
    expect(await announced(watcher)).toBeUndefined();
    writeFileSync(
      path,
      JSON.stringify({ count: 1, schema: 2, seq: 4, session: "game-coordinator" }),
    );
    // The first readable wake is announced.
    expect(await announced(watcher)).toMatchObject({ seq: 4 });
    writeFileSync(path, '{"count":1,"session":"game-');
    expect(await announced(watcher)).toBeUndefined();
    writeFileSync(
      path,
      JSON.stringify({ count: 1, schema: 2, seq: 5, session: "game-coordinator" }),
    );
    expect(await announced(watcher)).toMatchObject({ seq: 5 });
  });
});
