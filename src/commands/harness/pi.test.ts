import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { claudeFixture } from "../../adapters/claude/testFixture.ts";
import { processIdentity } from "../../adapters/shared/process.ts";
import { wakeText, writeWakeFile } from "../../adapters/shared/wakeFile.ts";
import { readWakeServerStatus } from "../../adapters/shared/wakeServer.ts";
import { command } from "../../core/cli/command.ts";
import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE, type Io } from "../../core/cli/io.ts";
import type { Layout } from "../../core/configuration/layout.ts";
import { scratchDirectory } from "../../core/testFixtures.ts";
import { sessionNamed } from "../../registry/crews.ts";
import { readRegistry } from "../../registry/store.ts";
import { registerSessions } from "../../registry/testRegistry.ts";
import { harnessExtension, harnessWakes } from "./pi.ts";

const FIRST = "01900000-0000-7000-8000-0000000000f1";
const SECOND = "01900000-0000-7000-8000-0000000000f2";
const ROAM = "01900000-0000-7000-8000-0000000000f3";
const CREW = "archies-dog-walks/art";
const SESSION = "archie-art";

function io(entry?: string): Io & { errors: string[]; output: string[] } {
  const errors: string[] = [];
  const output: string[] = [];
  return {
    cwd: "/",
    ...(entry === undefined ? {} : { entry }),
    env: {},
    err: (text) => void errors.push(text),
    errors,
    out: (text) => void output.push(text),
    output,
  };
}

function piFixture(): Layout {
  const { layout } = claudeFixture();
  registerSessions(layout, [
    { conversation: FIRST, crew: CREW, harness: "pi" },
    { conversation: ROAM, crew: "chibis-way-home/art", harness: "pi-roam" },
  ]);
  return layout;
}

/** Run `harness wakes` with `args` until `body` returns, then end its input. */
async function relay(
  layout: Layout,
  args: string[],
  body: (lines: string[]) => Promise<void> = async () => undefined,
  frontendPid = process.pid,
) {
  const caller = io();
  const input = new PassThrough();
  const lines: string[] = [];
  const done = harnessWakes(caller, layout.root, [...args, "--poll", "20ms"], {
    frontendPid,
    input,
    write: (line) => void lines.push(line),
  });
  await body(lines);
  input.end();
  return { code: await done, errors: caller.errors, lines };
}

describe("harness extension", () => {
  it("prints the absolute path of what each harness loads beside the running CLI", () => {
    const base = scratchDirectory("coordination-kit-package-");
    const entry = join(base, "dist", "cli.js");
    for (const path of ["extensions/pi.ts", "extensions/pi-roam/plugin.json"]) {
      mkdirSync(dirname(join(base, path)), { recursive: true });
      writeFileSync(join(base, path), "");
    }
    for (const [harness, path] of [
      ["pi", "extensions/pi.ts"],
      ["pi-roam", "extensions/pi-roam"],
    ] as const) {
      const caller = io(entry);
      expect(harnessExtension(caller, base, [harness])).toBe(EXIT_OK);
      expect(caller.output).toEqual([`${join(base, path)}\n`]);
    }
  });

  it("refuses a missing file and an unknown harness", () => {
    const caller = io(join(scratchDirectory("coordination-kit-package-"), "dist", "cli.js"));
    expect(harnessExtension(caller, "/", ["pi"])).toBe(EXIT_REFUSED);
    expect(caller.errors.join("")).toBe('{"error":"extension-unavailable"}\n');
    expect(harnessExtension(io(), "/", ["codex"])).toBe(EXIT_USAGE);
  });
});

describe("harness wakes", () => {
  it("prints each wake of a Pi session and records its frontend", async () => {
    const layout = piFixture();
    writeWakeFile(layout, { count: 1, session: SESSION });
    const text = wakeText(command(undefined, layout.root, "msg inbox"));
    const { code, lines } = await relay(
      layout,
      ["--harness", "pi", "--conversation", FIRST],
      async (lines) => {
        // A wake written while no relay ran is printed once at the start.
        await vi.waitFor(() => expect(lines).toHaveLength(1));
        writeWakeFile(layout, { count: 2, session: SESSION });
        await vi.waitFor(() => expect(lines).toHaveLength(2));
      },
    );
    expect(code).toBe(EXIT_OK);
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
      { seq: 1, text },
      { seq: 2, text },
    ]);
    expect(readWakeServerStatus(layout, SESSION)).toMatchObject({
      conversation: FIRST,
      frontend: {
        cwd: process.cwd(),
        pid: process.pid,
        startTime: processIdentity(process.pid)!.startTime,
      },
      pid: process.pid,
    });
  });

  it("records no frontend for a Pi Roam session", async () => {
    const layout = piFixture();
    await relay(layout, ["--harness", "pi-roam", "--conversation", ROAM], async () => {
      await vi.waitFor(() => expect(readWakeServerStatus(layout, "chibi-art")).not.toBeNull());
    });
    expect(readWakeServerStatus(layout, "chibi-art")).not.toHaveProperty("frontend");
  });

  it("moves the session after /new only when the same frontend served it", async () => {
    const layout = piFixture();
    await relay(layout, ["--harness", "pi", "--conversation", FIRST], async () => {
      await vi.waitFor(() => expect(readWakeServerStatus(layout, SESSION)).not.toBeNull());
    });
    const renewed = ["--harness", "pi", "--conversation", SECOND, "--from", FIRST];
    // Another process may not claim the session.
    const other = await relay(layout, renewed, undefined, process.ppid);
    expect(other.errors.join("")).toContain("rebind-frontend-mismatch");
    expect(sessionNamed(readRegistry(layout), SESSION)!.conversation).toBe(FIRST);

    const moved = await relay(layout, renewed, async () => {
      await vi.waitFor(() =>
        expect(readWakeServerStatus(layout, SESSION)?.conversation).toBe(SECOND),
      );
    });
    expect(moved.errors).toEqual([]);
    expect(sessionNamed(readRegistry(layout), SESSION)).toMatchObject({
      clearedFrom: [FIRST],
      conversation: SECOND,
    });
    // A repeat finds the move done.
    expect((await relay(layout, renewed)).errors).toEqual([]);
  });

  it("refuses --from for pi-roam and a noncanonical conversation", async () => {
    const layout = piFixture();
    const pass = { input: new PassThrough(), write: () => undefined };
    const roam = ["--harness", "pi-roam", "--conversation", ROAM, "--from", FIRST];
    expect(await harnessWakes(io(), layout.root, roam, pass)).toBe(EXIT_USAGE);
    const caller = io();
    const upper = ["--harness", "pi", "--conversation", FIRST.toUpperCase().replace("0", "A")];
    expect(await harnessWakes(caller, layout.root, upper, pass)).toBe(EXIT_REFUSED);
    expect(caller.errors.join("")).toBe('{"error":"invalid-conversation-id"}\n');
  });
});
