import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  ARCHIVE_RECORD,
  claudeFixture,
  RECIPIENT,
  runningClient,
  writeRecords,
  writeTranscript,
} from "../../adapters/claude/testFixture.ts";
import { connectionLive, readConnection } from "../../adapters/shared/connection.ts";
import { lastAct, recordAct } from "../../adapters/shared/kitAct.ts";
import { processFrontend } from "../../adapters/shared/process.ts";
import {
  connectionPath,
  readWakeFile,
  wakeFilePath,
  wakeText,
  writeWakeFile,
} from "../../adapters/shared/wakeFile.ts";
import { command } from "../../core/cli/command.ts";
import { EXIT_OK, EXIT_USAGE, type Io } from "../../core/cli/io.ts";
import type { Layout } from "../../core/configuration/layout.ts";
import { setWorkspaceWakePaused } from "../../core/configuration/workspaceWake.ts";
import { scratchDirectory, TEST_CLOCK } from "../../core/testFixtures.ts";
import { clearedCommand } from "../../launch/claude/launch.ts";
import { shellWords } from "../../launch/testing/workspace.ts";
import { sessionNamed } from "../../registry/sessions.ts";
import { readRegistry, updateRegistry } from "../../registry/store.ts";
import { registerSessions } from "../../registry/testRegistry.ts";
import { registry } from "../../store/context.ts";
import { sendMessage } from "../../store/messages/messages.ts";
import { OPERATOR_ACTOR } from "../../store/sessions/identity.ts";
import { storeFrontendRebind } from "../../store/sessions/rebind.ts";
import { withStore } from "../../store/testStore.ts";
import { storeContext } from "../store/context.ts";
import { type NextPorts, wakeNextWith } from "./next.ts";

/** The `seq` of the first wake of a file. */
const FIRST_SEQ = TEST_CLOCK().getTime() + 1;
const FIRST = "01900000-0000-7000-8000-0000000000f1";
const SECOND = "01900000-0000-7000-8000-0000000000f2";
const THIRD = "01900000-0000-7000-8000-0000000000f4";
const NEXT = "00000000-0000-4000-8000-0000000000f1";
const LATER = "00000000-0000-4000-8000-0000000000f2";
const PI_ROLE = "archies-dog-walks/art";
const PI_SESSION = "archie-art";
const SESSION = "game-coordinator";

interface Output {
  readonly after?: number;
  readonly notices: { seq: number; text: string }[];
  readonly state: unknown;
  readonly watch: string[];
}

function io(env: NodeJS.ProcessEnv = {}): Io & { errors: string[]; output: string[] } {
  const errors: string[] = [];
  const output: string[] = [];
  return {
    cwd: "/",
    env,
    err: (text) => void errors.push(text),
    errors,
    out: (text) => void output.push(text),
    output,
  };
}

interface ClientOptions {
  readonly args?: string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly harness?: string;
  readonly pid?: number;
  readonly ports?: NextPorts;
}

/** Runs the command as the service does for one client, handing on the state. */
function client(
  layout: Layout,
  conversation: string,
  { args = [], env = {}, harness = "claude", pid = process.pid, ports = {} }: ClientOptions = {},
) {
  const last: { state: unknown } = { state: null };
  const id = randomUUID();
  const errors: string[] = [];
  const run = async (event: "open" | "change" | "close" = "change"): Promise<Output> => {
    const caller = io(env);
    const input = JSON.stringify({ event, id, ...last });
    const words = ["--harness", harness, "--conversation", conversation, "--client", String(pid)];
    const code = await wakeNextWith({ ...ports, input: () => input })(caller, layout.root, [
      ...words,
      ...args,
    ]);
    expect(code, caller.errors.join("")).toBe(EXIT_OK);
    errors.push(...caller.errors);
    const output = JSON.parse(caller.output.join("")) as Output;
    Object.assign(last, { state: output.state });
    return output;
  };
  const seqs = async (event?: "open") => (await run(event)).notices.map(({ seq }) => seq);
  return { errors, id, run, seqs };
}

/** A message from the operator to `to`, and the wake of its session. */
function queue(layout: Layout, to = SESSION, session = SESSION): number {
  withStore(layout, (store) =>
    sendMessage(store, OPERATOR_ACTOR, { body: "Queued.", id: randomUUID(), to }),
  );
  return writeWakeFile(TEST_CLOCK, layout, { count: 1, session });
}

describe("the hook of a Claude session for /clear and /resume", () => {
  it("moves the session back to a conversation that it left, only in its own Claude", async () => {
    const { layout } = claudeFixture();
    const env = { HOME: layout.root };
    const hook = async (source: string, to: string, pid = process.ppid) => {
      const input = { hook_event_name: "SessionStart", session_id: to, source };
      const [, , ...args] = shellWords(clearedCommand(RECIPIENT));
      await wakeNextWith({ input: () => JSON.stringify(input) })(
        io(env),
        layout.root,
        args.map((word) => (word === '"$PPID"' ? String(pid) : word)),
      );
      const { clearedFrom, conversation } = sessionNamed(readRegistry(layout), SESSION)!;
      return [conversation, clearedFrom];
    };
    const { seqs } = client(layout, RECIPIENT, { env });
    // As at a start, which resumes the session's own conversation.
    expect(await hook("resume", RECIPIENT)).toEqual([RECIPIENT, undefined]);
    const cleared = [NEXT, [RECIPIENT]];
    expect(await hook("clear", NEXT)).toEqual(cleared);
    // No connection shows yet in which Claude the session runs.
    expect(await hook("resume", RECIPIENT)).toEqual(cleared);
    await seqs("open");
    expect(await hook("resume", RECIPIENT, process.pid)).toEqual(cleared);
    expect(await hook("resume", LATER)).toEqual(cleared);
    expect(await hook("resume", RECIPIENT)).toEqual([RECIPIENT, [NEXT]]);
    const seq = queue(layout);
    expect(await seqs()).toEqual([seq]);

    // A command of the conversation that it left, which its transcript shows as the later one, moves nothing.
    writeTranscript(join(layout.root, ".claude/projects/project"), NEXT, [RECIPIENT]);
    const later = { ...env, CLAUDE_CODE_SESSION_ID: NEXT };
    const found = registry({ clock: TEST_CLOCK, env: later, layout });
    expect(sessionNamed(found, SESSION)!.conversation).toBe(RECIPIENT);
    expect(await hook("clear", LATER)).toEqual([LATER, [NEXT, RECIPIENT]]);
  });

  it("moves the session at once, also after a second /clear, and never back", async () => {
    const { layout } = claudeFixture();
    const hook = async (to: string, fields = {}) => {
      const caller = io();
      const input = { hook_event_name: "SessionStart", session_id: to, source: "clear", ...fields };
      const [, , ...args] = shellWords(clearedCommand(RECIPIENT));
      const code = await wakeNextWith({ input: () => JSON.stringify(input) })(
        caller,
        layout.root,
        args.map((word) => (word === '"$PPID"' ? "42" : word)),
      );
      expect(caller.output).toEqual([]);
      const { clearedFrom, conversation } = sessionNamed(readRegistry(layout), SESSION)!;
      return { clearedFrom, code, conversation };
    };
    const first = { clearedFrom: [RECIPIENT], code: EXIT_OK, conversation: NEXT };
    expect(await hook(NEXT)).toEqual(first);
    expect(await hook(NEXT)).toEqual(first);
    const second = { clearedFrom: [RECIPIENT, NEXT], code: EXIT_OK, conversation: LATER };
    expect(await hook(LATER)).toEqual(second);
    expect(await hook(NEXT)).toEqual(second);
    expect(await hook("not-an-id")).toEqual({ ...second, code: EXIT_USAGE });
  });
});

describe("wake next", () => {
  it("announces each increase of the wake file once, with the senders", async () => {
    const { layout } = claudeFixture();
    const { run, seqs } = client(layout, RECIPIENT);
    const first = await run("open");
    expect(first.notices).toEqual([]);
    expect(first.watch).toContain(join(layout.varDir, "wake", `${SESSION}.json`));
    expect(first.watch).toContain(layout.registryFile);
    queue(layout);
    const text = wakeText(command(undefined, layout.root, "msg list"), [
      "coordination-kit/operator",
    ]);
    expect((await run()).notices).toEqual([{ seq: FIRST_SEQ, text }]);
    expect(await seqs()).toEqual([]);
    // Several increases between two runs are one wake.
    queue(layout);
    queue(layout);
    expect(await seqs()).toEqual([FIRST_SEQ + 2]);
  });

  it("announces at the start what came before it, also without a wake file", async () => {
    const { layout } = claudeFixture();
    withStore(layout, (store) =>
      sendMessage(store, OPERATOR_ACTOR, { body: "Early.", id: randomUUID(), to: SESSION }),
    );
    const early = client(layout, RECIPIENT);
    expect(await early.seqs("open")).toEqual([0]);
    expect(await early.seqs()).toEqual([]);
    queue(layout);
    expect(await client(layout, RECIPIENT).seqs("open")).toEqual([FIRST_SEQ]);
  });

  it("announces the messages of its first look once more only with a new one", async () => {
    const { layout } = claudeFixture();
    queue(layout);
    const { run, seqs } = client(layout, RECIPIENT);
    expect(await seqs("open")).toEqual([FIRST_SEQ]);
    await run();
    // The retry of a start.
    writeWakeFile(TEST_CLOCK, layout, { count: 1, session: SESSION });
    expect(await seqs()).toEqual([]);
    writeWakeFile(TEST_CLOCK, layout, { count: 1, session: SESSION });
    expect(await seqs()).toEqual([FIRST_SEQ + 2]);
    const other = client(layout, RECIPIENT);
    expect(await other.seqs("open")).toEqual([FIRST_SEQ + 2]);
    queue(layout);
    expect(await other.seqs()).toEqual([FIRST_SEQ + 3]);
  });

  describe("of a Pi Roam session that the role's Pi session joined", () => {
    const setup = async () => {
      const { layout } = claudeFixture();
      registerSessions(layout, [
        { address: PI_ROLE, conversation: FIRST, harness: "pi-roam" },
        { address: PI_ROLE, conversation: SECOND, harness: "pi" },
      ]);
      const [roam, pi] = readRegistry(layout).sessions.filter(({ address }) => address === PI_ROLE);
      const launchDir = join(layout.varDir, "launch");
      const act = () => lastAct(launchDir, roam!)?.act;
      const record = (what: "started" | "stopped") => recordAct(launchDir, roam!, what);
      const send = () => {
        withStore(layout, (store) =>
          sendMessage(store, OPERATOR_ACTOR, { body: "Queued.", id: randomUUID(), to: PI_ROLE }),
        );
      };
      return { act, layout, pi: pi!, record, roam: roam!, send };
    };

    it("wakes one that the user restored before its connection ended, and no archived one", async () => {
      const { act, layout, record, send } = await setup();
      let restored: boolean | null = false;
      const ports = { runs: () => restored };
      const { run, seqs } = client(layout, FIRST, { harness: "pi-roam", ports });
      const { watch } = await run("open");
      record("stopped");
      expect(watch.some((path) => path.endsWith(`${FIRST}.act.json`))).toBe(true);
      send();
      expect(await run()).toMatchObject({ after: 2000, notices: [] });
      expect(act()).toBe("stopped");
      restored = true;
      expect(await seqs()).toHaveLength(1);
      expect(act()).toBe("started");
      expect(await seqs()).toEqual([]);

      // Without an answer of the server, a connection that outlives an archive tells.
      record("stopped");
      restored = null;
      expect(await run()).toMatchObject({ after: 2000, notices: [] });
      const earlier = new Date(Date.now() - 10_000);
      utimesSync(
        join(layout.varDir, `launch/session-frontends/${FIRST}.act.json`),
        earlier,
        earlier,
      );
      expect(await seqs()).toHaveLength(1);
      expect(act()).toBe("started");
    });

    it("gives what waits, and the lead, to the role's running session after an archive", async () => {
      const { layout, pi, record, roam, send } = await setup();
      const stop = vi.fn();
      const roamClient = client(layout, FIRST, { harness: "pi-roam", ports: { stop } });
      await roamClient.run("open");
      const piClient = client(layout, SECOND, { harness: "pi" });
      expect(await piClient.seqs("open")).toEqual([]);
      send();
      expect(await piClient.seqs()).toEqual([]);
      expect(readWakeFile(wakeFilePath(layout, pi.name))).toBe("absent");
      record("started");
      await roamClient.run("close");
      expect(stop).toHaveBeenCalledExactlyOnceWith(roam.name);
      expect(await piClient.seqs()).toHaveLength(1);
    });
  });

  it("announces nothing for messages that the session already read, nor for a broken file", async () => {
    const { layout } = claudeFixture();
    const { run, seqs } = client(layout, RECIPIENT);
    writeWakeFile(TEST_CLOCK, layout, { count: 1, session: SESSION });
    withStore(layout, () => undefined);
    expect(await seqs("open")).toEqual([]);
    const path = join(layout.varDir, "wake", `${SESSION}.json`);
    writeFileSync(path, "{");
    expect((await run()).notices).toEqual([]);
  });

  it("announces what waits when the wake file broke, and each wake after it", async () => {
    const { layout } = claudeFixture();
    const { run, seqs } = client(layout, RECIPIENT);
    await run("open");
    queue(layout);
    expect(await seqs()).toEqual([FIRST_SEQ]);
    const path = join(layout.varDir, "wake", `${SESSION}.json`);
    writeFileSync(path, "{");
    expect(await seqs()).toEqual([]);
    // A service that starts now announces what waits.
    expect(await client(layout, RECIPIENT, { pid: process.pid }).seqs("open")).toEqual([0]);
    queue(layout);
    expect(await seqs()).toEqual([FIRST_SEQ]);
    // A file that was removed counts from the start again.
    rmSync(path);
    expect(await seqs()).toEqual([]);
    queue(layout);
    expect(await seqs()).toEqual([FIRST_SEQ]);
  });

  it("announces a wake that comes right after the wake folder was removed", async () => {
    const { layout } = claudeFixture();
    const { run, seqs } = client(layout, RECIPIENT);
    await run("open");
    queue(layout);
    expect(await seqs()).toEqual([FIRST_SEQ]);
    rmSync(join(layout.varDir, "wake"), { recursive: true });
    // The run that the removal starts finds the next wake already.
    const later = () => new Date(TEST_CLOCK().getTime() + 1000);
    const seq = writeWakeFile(later, layout, { count: 1, session: SESSION });
    expect(await seqs()).toEqual([seq]);
  });

  it("waits for the end of a pause, whose file it watches", async () => {
    const { layout } = claudeFixture();
    const { run, seqs } = client(layout, RECIPIENT);
    await run("open");
    await setWorkspaceWakePaused(layout, true);
    queue(layout);
    const paused = await run();
    expect(paused.notices).toEqual([]);
    expect(paused.watch).toContain(join(layout.varDir, "workspace-wakes-paused.json"));
    await setWorkspaceWakePaused(layout, false);
    expect(await seqs()).toEqual([FIRST_SEQ]);
  });

  it("holds a wake while the client's parent is in a directory", async () => {
    const { layout } = claudeFixture();
    const base = realpathSync(scratchDirectory("coordination-kit-hold-"));
    const link = join(scratchDirectory("coordination-kit-hold-"), "link");
    symlinkSync(base, link);
    let directory: string | null = base;
    const { run, seqs } = client(layout, RECIPIENT, {
      args: ["--hold-in", "/nonexistent", "--hold-in", link],
      ports: { parentDirectory: () => directory },
    });
    await run("open");
    queue(layout);
    expect(await run()).toMatchObject({ after: 1000, notices: [] });
    directory = null;
    expect(await run()).toMatchObject({ after: 1000, notices: [] });
    directory = "/";
    expect(await seqs()).toEqual([FIRST_SEQ]);
  });

  it("stops an archived session instead of waking it", async () => {
    const { base, layout } = claudeFixture();
    const env = { CLAUDE_CONFIG_DIR: join(base, "claude") };
    const stop = vi.fn();
    writeRecords(join(base, "claude", "projects", "p"), RECIPIENT, [ARCHIVE_RECORD]);
    queue(layout);
    const { run } = client(layout, RECIPIENT, { env, ports: { stop } });
    expect((await run("open")).notices).toEqual([]);
    expect(stop).toHaveBeenCalledWith(SESSION);
  });

  it("refuses bad arguments", async () => {
    const { layout } = claudeFixture();
    const refused = async (...args: string[]) => {
      const caller = io();
      expect(await wakeNextWith({ input: () => "{}" })(caller, layout.root, args)).toBe(EXIT_USAGE);
      return caller.errors.join("");
    };
    const words = ["--conversation", FIRST, "--client", "1", "--harness"];
    expect(await refused(...words, "codex")).toContain(
      "--harness must be claude, grok, pi, pi-roam",
    );
    expect(await refused(...words, "pi-roam", "--from", SECOND)).toContain("--from is only for pi");
    expect(await refused(...words, "claude", "--hold-in", "x")).toContain("an absolute path");
    expect(await refused(...words, "claude")).toContain("not run by hand");
    expect(await refused("--harness", "pi", "--client", "1", "--conversation", "X")).toContain(
      "--conversation must be a conversation ID",
    );
  });
});

describe("the connection of wake next", () => {
  it("records its client and follows a restart of the service", async () => {
    const { layout } = claudeFixture();
    const one = client(layout, RECIPIENT);
    await one.run("open");
    expect(readConnection(layout, SESSION)).toEqual({
      address: SESSION,
      client: processFrontend(process.pid),
      conversation: RECIPIENT,
      id: one.id,
      schema: 1,
      session: SESSION,
    });
    // The same process again: its earlier connection no longer counts, and its late end neither.
    const two = client(layout, RECIPIENT);
    await two.run("open");
    await one.run("close");
    expect(readConnection(layout, SESSION)).toMatchObject({ id: two.id });
    // Without the file, nothing would show that a Claude session stopped.
    await two.run("close");
    expect(readConnection(layout, SESSION)).toMatchObject({ id: two.id });
  });

  it("writes a broken connection file again", async () => {
    const { layout } = claudeFixture();
    const path = connectionPath(layout, SESSION);
    mkdirSync(join(layout.varDir, "wake"), { recursive: true });
    writeFileSync(path, "{");
    expect(readConnection(layout, SESSION)).toBe("invalid");
    const { id, run } = client(layout, RECIPIENT);
    await run("open");
    expect(readConnection(layout, SESSION)).toMatchObject({ id });
  });

  it("waits while another process holds the session, then takes over", async () => {
    const { layout } = claudeFixture();
    const { child, connection } = await runningClient(layout, SESSION);
    queue(layout);
    const { id, run, seqs } = client(layout, RECIPIENT);
    const waiting = await run("open");
    expect(waiting.notices).toEqual([]);
    expect(waiting.watch).toContain(connectionPath(layout, SESSION));
    expect(readConnection(layout, SESSION)).toEqual(connection);
    const exited = new Promise((done) => {
      child.once("exit", done);
    });
    child.kill("SIGKILL");
    await exited;
    expect(await seqs()).toEqual([FIRST_SEQ]);
    expect(readConnection(layout, SESSION)).toMatchObject({ id });
  });

  it("finds a session that joins later, and through clears that no command recorded", async () => {
    const { base, layout } = claudeFixture();
    queue(layout);
    const later = client(layout, NEXT);
    expect(await later.run("open")).toMatchObject({ notices: [], watch: [layout.registryFile] });
    updateRegistry(TEST_CLOCK, layout, 1, (draft) => {
      draft.sessions.find(({ name }) => name === SESSION)!.conversation = NEXT;
    });
    expect(await later.seqs()).toEqual([FIRST_SEQ]);
    writeTranscript(join(base, "claude", "projects", "p"), LATER, [RECIPIENT, NEXT]);
    const env = { CLAUDE_CONFIG_DIR: join(base, "claude") };
    expect(await client(layout, LATER, { env }).seqs("open")).toEqual([FIRST_SEQ]);
  });

  it("starts again for a new record of its session, and leaves the old one", async () => {
    const { layout } = claudeFixture();
    const { run, seqs } = client(layout, RECIPIENT);
    queue(layout);
    queue(layout);
    expect(await seqs("open")).toEqual([FIRST_SEQ + 1]);
    updateRegistry(TEST_CLOCK, layout, 1, (draft) => {
      draft.sessions.find(({ name }) => name === SESSION)!.joinedAt = "2030-01-01T00:00:00.000Z";
    });
    expect(await seqs()).toEqual([FIRST_SEQ + 1]);
    updateRegistry(TEST_CLOCK, layout, 2, (draft) => {
      draft.sessions = draft.sessions.filter(({ name }) => name !== SESSION);
    });
    expect((await run()).notices).toEqual([]);
  });
});

it("connects a Vibe session while its relay serves it", async () => {
  const { layout } = claudeFixture();
  registerSessions(layout, [{ address: PI_ROLE, conversation: FIRST, harness: "vibe" }]);
  const { run, seqs } = client(layout, FIRST, { harness: "vibe" });
  queue(layout, PI_ROLE, PI_SESSION);
  expect(await seqs("open")).toEqual([FIRST_SEQ]);
  expect(connectionLive(layout, PI_SESSION)).toBe(true);
  // As when the window shows another conversation.
  await run("close");
  expect(connectionLive(layout, PI_SESSION)).toBe(false);
});

describe("wake next for Pi", () => {
  function piFixture(): Layout {
    const { layout } = claudeFixture();
    registerSessions(layout, [{ address: PI_ROLE, conversation: FIRST, harness: "pi" }]);
    return layout;
  }
  const moved = (layout: Layout) => {
    const { clearedFrom, conversation } = sessionNamed(readRegistry(layout), PI_SESSION)!;
    return { clearedFrom, conversation };
  };
  /** The errors of a client that starts after `/new` from `from`. */
  const renew = async (layout: Layout, to: string, from: string[], pid = process.pid) => {
    const args = from.flatMap((id) => ["--from", id]);
    const { errors, run } = client(layout, to, {
      args,
      env: { HOME: layout.root },
      harness: "pi",
      pid,
    });
    await run("open");
    return errors;
  };
  const served = async () => {
    const layout = piFixture();
    await client(layout, FIRST, { harness: "pi" }).run("open");
    return layout;
  };

  it("removes the connection file of a session that a living Pi process left", async () => {
    const layout = piFixture();
    const { run } = client(layout, FIRST, { harness: "pi" });
    await run("open");
    expect(existsSync(connectionPath(layout, PI_SESSION))).toBe(true);
    await run("close");
    expect(existsSync(connectionPath(layout, PI_SESSION))).toBe(false);
  });

  it("moves the session after /new only for the Pi process that showed it", async () => {
    const layout = await served();
    expect((await renew(layout, SECOND, [FIRST], process.ppid)).join("")).toContain(
      "rebind-frontend-mismatch",
    );
    expect(moved(layout)).toEqual({ clearedFrom: undefined, conversation: FIRST });
    // A fork's conversation leads to no session.
    expect((await renew(layout, SECOND, [THIRD])).join("")).toContain("rebind-source-mismatch");
    expect(await renew(layout, SECOND, [FIRST])).toEqual([]);
    expect(moved(layout)).toEqual({ clearedFrom: [FIRST], conversation: SECOND });
    expect(readConnection(layout, PI_SESSION)).toMatchObject({ conversation: SECOND });
    // A repeat finds the move done.
    expect(await renew(layout, SECOND, [FIRST])).toEqual([]);
  });

  it("ends two quick /new on the last conversation in every order", async () => {
    const chain = { clearedFrom: [FIRST, SECOND], conversation: THIRD };
    let layout = await served();
    await renew(layout, SECOND, [FIRST]);
    await renew(layout, THIRD, [FIRST, SECOND]);
    expect(moved(layout)).toEqual(chain);
    // The second client first; the first one's later move changes nothing.
    layout = await served();
    expect(await renew(layout, THIRD, [FIRST, SECOND])).toEqual([]);
    expect(await renew(layout, SECOND, [FIRST])).toEqual([]);
    expect(moved(layout)).toEqual(chain);
    // The first move committed before its client recorded the new conversation.
    layout = await served();
    const frontend = processFrontend(process.pid)!;
    await storeFrontendRebind(storeContext(io(), layout.root), {
      from: [FIRST],
      frontend,
      to: SECOND,
      version: "0",
    });
    expect(await renew(layout, THIRD, [FIRST, SECOND])).toEqual([]);
    expect(moved(layout)).toEqual(chain);
    layout = await served();
    await Promise.all([renew(layout, SECOND, [FIRST]), renew(layout, THIRD, [FIRST, SECOND])]);
    expect(moved(layout)).toEqual(chain);
  });

  it("moves the session back after a /resume of a conversation that it left, without instructions", async () => {
    const layout = await served();
    for (let round = 0; round < 2; round++) {
      // eslint-disable-next-line no-await-in-loop
      expect(await renew(layout, SECOND, [FIRST])).toEqual([]);
      expect(moved(layout)).toEqual({ clearedFrom: [FIRST], conversation: SECOND });
      // eslint-disable-next-line no-await-in-loop
      expect(await renew(layout, FIRST, [SECOND])).toEqual([]);
      expect(moved(layout)).toEqual({ clearedFrom: [SECOND], conversation: FIRST });
    }
    withStore(layout, (store) => {
      expect(store.index.rows("sessions").map(({ conversation }) => conversation)).toEqual([FIRST]);
      expect(store.index.rows("messages")).toHaveLength(1);
    });
  });

  it("moves a session no client found yet, as after a join just before /new", async () => {
    const layout = piFixture();
    expect(await renew(layout, SECOND, [FIRST])).toEqual([]);
    expect(moved(layout)).toEqual({ clearedFrom: [FIRST], conversation: SECOND });
  });
});
