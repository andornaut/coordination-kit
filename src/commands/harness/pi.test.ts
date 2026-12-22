import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout } from "node:timers/promises";

import { describe, expect, it, vi } from "vitest";

import { claudeFixture } from "../../adapters/claude/testFixture.ts";
import { processFrontend, processIdentity } from "../../adapters/shared/process.ts";
import { wakeText, writeWakeFile } from "../../adapters/shared/wakeFile.ts";
import { readWakeServerStatus } from "../../adapters/shared/wakeServer.ts";
import { command } from "../../core/cli/command.ts";
import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE, type Io } from "../../core/cli/io.ts";
import type { Layout } from "../../core/configuration/layout.ts";
import { scratchDirectory } from "../../core/testFixtures.ts";
import { sessionNamed } from "../../registry/crews.ts";
import { readRegistry } from "../../registry/store.ts";
import { registerSessions } from "../../registry/testRegistry.ts";
import { sendMessage } from "../../store/messages/messages.ts";
import { storeInbox, storeSend } from "../../store/messages/service.ts";
import { OPERATOR_ACTOR } from "../../store/sessions/identity.ts";
import { storeFrontendRebind, storeJoin, storeLeave } from "../../store/sessions/service.ts";
import { withStore } from "../../store/testStore.ts";
import { storeContext } from "../store/context.ts";
import { harnessExtension, harnessWakes } from "./pi.ts";

const FIRST = "01900000-0000-7000-8000-0000000000f1";
const SECOND = "01900000-0000-7000-8000-0000000000f2";
const ROAM = "01900000-0000-7000-8000-0000000000f3";
const THIRD = "01900000-0000-7000-8000-0000000000f4";
const CREW = "archies-dog-walks/art";
const SESSION = "archie-art";

function io(
  entry?: string,
  env: NodeJS.ProcessEnv = {},
): Io & { errors: string[]; output: string[] } {
  const errors: string[] = [];
  const output: string[] = [];
  return {
    cwd: "/",
    ...(entry === undefined ? {} : { entry }),
    env,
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

/** A message from the operator to the Pi session's crew, and its wake. */
function queue(layout: Layout): void {
  withStore(layout, (store) =>
    sendMessage(store, OPERATOR_ACTOR, { body: "Queued.", id: randomUUID(), to: CREW }),
  );
  writeWakeFile(layout, { count: 1, session: SESSION });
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
    queue(layout);
    const text = wakeText(command(undefined, layout.root, "msg inbox"));
    const { code, lines } = await relay(
      layout,
      ["--harness", "pi", "--conversation", FIRST],
      async (lines) => {
        // A wake written while no relay ran is printed once at the start, as its message waits.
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

  it("prints no wake at a start after the inbox was read, and the next wake", async () => {
    const layout = piFixture();
    queue(layout);
    const first = await relay(layout, ["--harness", "pi", "--conversation", FIRST], (lines) =>
      vi.waitFor(() => expect(lines).toHaveLength(1)),
    );
    expect(first.lines).toHaveLength(1);
    await storeInbox(storeContext(io(undefined, { PI_SESSION_ID: FIRST }), layout.root));
    const second = await relay(
      layout,
      ["--harness", "pi", "--conversation", FIRST],
      async (lines) => {
        await setTimeout(300);
        expect(lines).toEqual([]);
        writeWakeFile(layout, { count: 1, session: SESSION });
        await vi.waitFor(() => expect(lines).toHaveLength(1));
      },
    );
    expect(second.lines.map((line) => JSON.parse(line) as unknown)).toMatchObject([{ seq: 2 }]);
  });

  it("reads as running and prints the next wake once after the session leaves and joins", async () => {
    const layout = piFixture();
    queue(layout);
    const context = storeContext(io(undefined, { PI_SESSION_ID: FIRST }), layout.root);
    const { lines } = await relay(
      layout,
      ["--harness", "pi", "--conversation", FIRST],
      async (lines) => {
        await vi.waitFor(() => expect(lines).toHaveLength(1));
        await storeLeave(context, {});
        await storeJoin(context, { address: CREW, version: "0.0.0" });
        // The new session's wake file starts at seq 1 again, below the seq already printed.
        expect(writeWakeFile(layout, { count: 1, session: SESSION })).toBe(1);
        await vi.waitFor(() => expect(lines).toHaveLength(2));
        await vi.waitFor(() =>
          expect(readWakeServerStatus(layout, SESSION)?.pid).toBe(process.pid),
        );
        await setTimeout(200);
      },
    );
    expect(lines.map((line) => JSON.parse(line) as unknown)).toMatchObject([
      { seq: 1 },
      { seq: 1 },
    ]);
  });

  it("prints one wake at a start without a wake file while a message waits", async () => {
    const layout = piFixture();
    const operator = storeContext(io(), layout.root);
    // Sent before the relay runs: the wake is refused and writes no file.
    expect((await storeSend(operator, { body: "First.", to: CREW })).wake.status).toBe("refused");
    const { lines } = await relay(
      layout,
      ["--harness", "pi", "--conversation", FIRST],
      async (lines) => {
        await vi.waitFor(() => expect(lines).toHaveLength(1));
        // A wake file with seq 1 is still announced.
        await storeSend(operator, { body: "Second.", to: CREW });
        await vi.waitFor(() => expect(lines).toHaveLength(2));
        await setTimeout(200);
      },
    );
    expect(lines.map((line) => JSON.parse(line) as unknown)).toMatchObject([
      { seq: 0 },
      { seq: 1 },
    ]);
  });

  it("prints one wake for a message sent once its status is written, before or after the check", async () => {
    const layout = piFixture();
    const operator = storeContext(io(), layout.root);
    const { lines } = await relay(
      layout,
      ["--harness", "pi", "--conversation", FIRST],
      async (lines) => {
        await vi.waitFor(() =>
          expect(readWakeServerStatus(layout, SESSION)?.pid).toBe(process.pid),
        );
        expect((await storeSend(operator, { body: "First.", to: CREW })).wake.status).toBe(
          "accepted",
        );
        await vi.waitFor(() => expect(lines).toHaveLength(1));
        await setTimeout(200);
      },
    );
    expect(lines.map((line) => JSON.parse(line) as unknown)).toMatchObject([{ seq: 1 }]);
  });

  it("prints one wake for a message to a session that joined after its relay started", async () => {
    const layout = piFixture();
    const context = storeContext(io(undefined, { PI_SESSION_ID: THIRD }), layout.root);
    const operator = storeContext(io(), layout.root);
    const { lines } = await relay(
      layout,
      ["--harness", "pi", "--conversation", THIRD],
      async (lines) => {
        await setTimeout(100);
        const { session } = await storeJoin(context, { address: CREW, version: "0.0.0" });
        await storeSend(operator, { body: "First.", session: session.name });
        await vi.waitFor(() => expect(lines).toHaveLength(1));
        await setTimeout(200);
      },
    );
    expect(lines).toHaveLength(1);
  });

  it("records no frontend for a Pi Roam session", async () => {
    const layout = piFixture();
    await relay(layout, ["--harness", "pi-roam", "--conversation", ROAM], async () => {
      await vi.waitFor(() => expect(readWakeServerStatus(layout, "chibi-art")).not.toBeNull());
    });
    expect(readWakeServerStatus(layout, "chibi-art")).not.toHaveProperty("frontend");
  });

  /** The session's conversation and clear chain. */
  const moved = (layout: Layout) => {
    const { clearedFrom, conversation } = sessionNamed(readRegistry(layout), SESSION)!;
    return { clearedFrom, conversation };
  };
  const renew = (to: string, ...from: string[]) => [
    "--harness",
    "pi",
    "--conversation",
    to,
    ...from.flatMap((id) => ["--from", id]),
  ];
  /** A relay for FIRST ran from this process and recorded it as the frontend. */
  const served = async () => {
    const layout = piFixture();
    await relay(layout, ["--harness", "pi", "--conversation", FIRST], async () => {
      await vi.waitFor(() => expect(readWakeServerStatus(layout, SESSION)).not.toBeNull());
    });
    return layout;
  };

  it("moves the session after /new only for the Pi process that showed it", async () => {
    const layout = await served();
    // Another process may not claim the session.
    const other = await relay(layout, renew(SECOND, FIRST), undefined, process.ppid);
    expect(other.errors.join("")).toContain("rebind-frontend-mismatch");
    expect(moved(layout)).toEqual({ clearedFrom: undefined, conversation: FIRST });
    // A fork's conversation leads to no session.
    const fork = await relay(layout, renew(SECOND, THIRD));
    expect(fork.errors.join("")).toContain("rebind-source-mismatch");

    const renewed = await relay(layout, renew(SECOND, FIRST), async () => {
      await vi.waitFor(() =>
        expect(readWakeServerStatus(layout, SESSION)?.conversation).toBe(SECOND),
      );
    });
    expect(renewed.errors).toEqual([]);
    expect(moved(layout)).toEqual({ clearedFrom: [FIRST], conversation: SECOND });
    // A repeat finds the move done.
    expect((await relay(layout, renew(SECOND, FIRST))).errors).toEqual([]);
    expect(moved(layout)).toEqual({ clearedFrom: [FIRST], conversation: SECOND });
  });

  it("ends two quick /new on the last conversation in every order", async () => {
    const chain = { clearedFrom: [FIRST, SECOND], conversation: THIRD };
    // In order, each relay moving the session before the next starts.
    let layout = await served();
    await relay(layout, renew(SECOND, FIRST));
    await relay(layout, renew(THIRD, FIRST, SECOND));
    expect(moved(layout)).toEqual(chain);
    // The second relay first; the first one's later move changes nothing.
    layout = await served();
    expect((await relay(layout, renew(THIRD, FIRST, SECOND))).errors).toEqual([]);
    expect((await relay(layout, renew(SECOND, FIRST))).errors).toEqual([]);
    expect(moved(layout)).toEqual(chain);
    // The first move committed before its relay recorded the new conversation.
    layout = await served();
    const frontend = processFrontend(process.pid)!;
    const context = storeContext(io(), layout.root);
    await storeFrontendRebind(context, { frontend, from: [FIRST], to: SECOND, version: "0" });
    expect(readWakeServerStatus(layout, SESSION)?.conversation).toBe(FIRST);
    expect((await relay(layout, renew(THIRD, FIRST, SECOND))).errors).toEqual([]);
    expect(moved(layout)).toEqual(chain);
    // Both at once.
    layout = await served();
    await Promise.all([
      relay(layout, renew(SECOND, FIRST)),
      relay(layout, renew(THIRD, FIRST, SECOND)),
    ]);
    expect(moved(layout)).toEqual(chain);
  });

  it("moves a session no relay found yet, as after a join just before /new", async () => {
    const layout = piFixture();
    expect((await relay(layout, renew(SECOND, FIRST))).errors).toEqual([]);
    expect(moved(layout)).toEqual({ clearedFrom: [FIRST], conversation: SECOND });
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
