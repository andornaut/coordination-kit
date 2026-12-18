import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { claudeFixture } from "./testFixture.ts";
import { wakeFilePath, wakeText, WakeWatcher, writeWakeFile } from "./wakeFile.ts";

const WAKE = { count: 2, role: "game-coordinator" };
const ROLE = WAKE.role;

describe("wake files", () => {
  it("is keyed by role under .coordination-kit/ without an active protocol and advances seq", () => {
    const { layout } = claudeFixture();
    const path = wakeFilePath(layout, ROLE);
    expect(path).toBe(join(layout.varDir, "wake", "roles", "game-coordinator.json"));
    expect(wakeFilePath(layout, "archies-dog-walks/tech")).toBe(
      join(layout.varDir, "wake", "roles", "archies-dog-walks", "tech.json"),
    );
    expect(existsSync(path)).toBe(false);
    expect(writeWakeFile(layout, WAKE)).toBe(1);
    expect(writeWakeFile(layout, { ...WAKE, count: 3 })).toBe(2);
    expect(new WakeWatcher(() => path).poll()).toEqual({
      count: 3,
      role: "game-coordinator",
      seq: 2,
    });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      count: 3,
      role: "game-coordinator",
      schema: 1,
      seq: 2,
    });
    // The current notice names no role: the inbox reads the session's binding.
    expect(wakeText(ROLE)).toBe(
      "Coordination Kit notice: run `coordination-kit msg inbox`, act on requests within your " +
        "authority and ask the user only for their decisions.",
    );
    expect(wakeText(ROLE, "action-v3")).toBe(
      "Coordination Kit notice. Collect your durable inbox with " +
        "`coordination-kit msg inbox`. " +
        "Act now on requests already within your authority. " +
        "Prompt the user only if an action requires their decision.",
    );
    expect(wakeText(ROLE, "action-v2")).toBe(
      "Coordination Kit notice. Collect your durable inbox with " +
        "`coordination-kit msg inbox --role game-coordinator`. " +
        "Act now on requests already within your authority. " +
        "Prompt the user only if an action requires their decision.",
    );
  });

  it("refuses an invalid wake and a torn file whose seq is unknown", () => {
    const { layout } = claudeFixture();
    expect(() => writeWakeFile(layout, { count: 0, role: "game-coordinator" })).toThrow();
    expect(() => writeWakeFile(layout, { count: 1, role: "../x" })).toThrow();
    expect(() => wakeFilePath(layout, "../x")).toThrow();
    const path = wakeFilePath(layout, ROLE);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '{"schema":1,"seq":');
    expect(new WakeWatcher(() => path).poll()).toBeUndefined();
    expect(() => writeWakeFile(layout, WAKE)).toThrow(/unreadable/);
    for (const value of [
      { count: 1, role: "game-coordinator", schema: 1, seq: 0 },
      { count: 1, role: "game-coordinator", schema: 2, seq: 1 },
      { count: 1, extra: true, role: "game-coordinator", schema: 1, seq: 1 },
      { count: 1.5, role: "game-coordinator", schema: 1, seq: 1 },
    ]) {
      writeFileSync(path, JSON.stringify(value));
      expect(new WakeWatcher(() => path).poll(), JSON.stringify(value)).toBeUndefined();
      expect(() => writeWakeFile(layout, WAKE), JSON.stringify(value)).toThrow(/unreadable/);
    }
  });
});

describe("WakeWatcher", () => {
  it("announces each seq increase once, coalescing increases between polls", () => {
    const { layout } = claudeFixture();
    const path = wakeFilePath(layout, ROLE);
    const watcher = new WakeWatcher(() => path);
    expect(existsSync(path)).toBe(false);
    expect(watcher.poll()).toBeUndefined();
    writeWakeFile(layout, WAKE);
    expect(watcher.poll()).toEqual({ ...WAKE, seq: 1 });
    expect(watcher.poll()).toBeUndefined();
    writeWakeFile(layout, WAKE);
    writeWakeFile(layout, { ...WAKE, count: 5 });
    expect(watcher.poll()).toEqual({ count: 5, role: "game-coordinator", seq: 3 });
    expect(watcher.poll()).toBeUndefined();
  });

  it("announces a wake present at startup once and never announces a lower seq", () => {
    const { layout } = claudeFixture();
    const path = wakeFilePath(layout, ROLE);
    writeWakeFile(layout, WAKE);
    writeWakeFile(layout, WAKE);
    const watcher = new WakeWatcher(() => path);
    expect(watcher.poll()).toEqual({ ...WAKE, seq: 2 });
    expect(watcher.poll()).toBeUndefined();
    writeFileSync(path, JSON.stringify({ count: 1, role: "game-coordinator", schema: 1, seq: 1 }));
    expect(watcher.poll()).toBeUndefined();
    writeFileSync(path, JSON.stringify({ count: 1, role: "game-coordinator", schema: 1, seq: 2 }));
    expect(watcher.poll()).toBeUndefined();
    writeFileSync(path, JSON.stringify({ count: 1, role: "game-coordinator", schema: 1, seq: 3 }));
    expect(watcher.poll()).toMatchObject({ seq: 3 });
  });

  it("survives a missing, torn or unlocatable file", () => {
    const { layout } = claudeFixture();
    const path = wakeFilePath(layout, ROLE);
    let locatable = false;
    const watcher = new WakeWatcher(() => {
      if (!locatable) {
        throw new Error("protocol selection unavailable");
      }
      return path;
    });
    expect(watcher.poll()).toBeUndefined();
    locatable = true;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{");
    expect(watcher.poll()).toBeUndefined();
    writeFileSync(path, JSON.stringify({ count: 1, role: "game-coordinator", schema: 1, seq: 4 }));
    // The first readable wake is announced.
    expect(watcher.poll()).toMatchObject({ seq: 4 });
    writeFileSync(path, '{"count":1,"role":"game-');
    expect(watcher.poll()).toBeUndefined();
    writeFileSync(path, JSON.stringify({ count: 1, role: "game-coordinator", schema: 1, seq: 5 }));
    expect(watcher.poll()).toMatchObject({ seq: 5 });
  });
});
