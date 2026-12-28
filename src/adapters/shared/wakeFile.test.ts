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

import { describe, expect, it } from "vitest";

import { command } from "../../core/cli/command.ts";
import { claudeFixture } from "../claude/testFixture.ts";
import {
  connectionPath,
  isWakeText,
  readWakeFile,
  wakeFilePath,
  wakeText,
  writeWakeFile,
} from "./wakeFile.ts";

const WAKE = { count: 2, session: "game-coordinator" };
const SESSION = WAKE.session;

describe("wake files", () => {
  it("is keyed by session under .coordination-kit/wake/ and advances seq", () => {
    const { layout } = claudeFixture();
    const path = wakeFilePath(layout, SESSION);
    expect(path).toBe(join(layout.varDir, "wake", "game-coordinator.json"));
    expect(connectionPath(layout, "archie-tech")).toBe(
      join(layout.varDir, "wake", "archie-tech.connection.json"),
    );
    expect(existsSync(path)).toBe(false);
    expect(readWakeFile(path)).toBe("absent");
    expect(writeWakeFile(layout, WAKE)).toBe(1);
    expect(writeWakeFile(layout, { ...WAKE, count: 3 })).toBe(2);
    expect(readWakeFile(path)).toEqual({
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

  it("refuses an invalid wake and a torn file whose seq is unknown", () => {
    const { layout } = claudeFixture();
    expect(() => writeWakeFile(layout, { count: 0, session: "game-coordinator" })).toThrow();
    expect(() => writeWakeFile(layout, { count: 1, session: "../x" })).toThrow();
    expect(() => wakeFilePath(layout, "../x")).toThrow();
    const path = wakeFilePath(layout, SESSION);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '{"schema":2,"seq":');
    expect(readWakeFile(path)).toBe("invalid");
    expect(() => writeWakeFile(layout, WAKE)).toThrow(/unreadable/);
    for (const value of [
      { count: 1, schema: 2, seq: 0, session: "game-coordinator" },
      { count: 1, schema: 1, seq: 1, session: "game-coordinator" },
      { count: 1, extra: true, schema: 2, seq: 1, session: "game-coordinator" },
      { count: 1.5, schema: 2, seq: 1, session: "game-coordinator" },
    ]) {
      writeFileSync(path, JSON.stringify(value));
      expect(readWakeFile(path), JSON.stringify(value)).toBe("invalid");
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
});
