import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";

import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { connectControl, type RpcClient } from "../adapters/codex/rpc.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import {
  CLAUDE_COORDINATOR,
  CLAUDE_TECH,
  CODEX_TECH,
  makeFixture,
  registryInput,
  scratchDirectory,
  TEST_CLOCK,
} from "../core/testFixtures.ts";
import type { Registry } from "../registry/schema.ts";
import { createRegistry } from "../registry/store.ts";
import { type RoleCheck, roleCheck, roleCheckCommand } from "./roleCheck.ts";

vi.mock("../adapters/codex/rpc.ts", async (original) => ({
  ...(await original<typeof import("../adapters/codex/rpc.ts")>()),
  connectControl: vi.fn(() => Promise.reject(new Error("unexpected native connection"))),
}));

beforeEach(() => vi.clearAllMocks());

const GAME = "archies-dog-walks";
const ART_CODEX = "00000000-0000-4000-8000-0000000000e1";
const GAMEPLAY_CODEX = "00000000-0000-4000-8000-0000000000e2";

type Draft = Record<string, unknown> & { roles: Record<string, unknown> };

function registry(change: (draft: Draft) => void): Registry {
  const draft = { ...registryInput(), revision: 7 } as unknown as Draft;
  change(draft);
  return draft as unknown as Registry;
}

/** A home whose Claude projects hold a transcript for each given conversation. */
function home(...conversations: string[]): string {
  const directory = scratchDirectory("role-check-home-");
  const projects = join(directory, ".claude", "projects", "fixture");
  mkdirSync(projects, { recursive: true });
  for (const conversation of conversations) {
    writeFileSync(join(projects, `${conversation}.jsonl`), "{}\n");
  }
  return directory;
}

/** A listening Unix socket the Codex probe can stat; the connection itself is mocked. */
async function socket(): Promise<string> {
  const path = join(scratchDirectory("role-check-socket-"), "control.sock");
  const server: Server = createServer();
  await new Promise<void>((resolve) => {
    server.listen(path, resolve);
  });
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  return path;
}

function client(threads: Record<string, unknown>): RpcClient & { close: () => void } {
  return {
    call: vi.fn((_method: string, params: unknown) => {
      const thread = threads[(params as { threadId: string }).threadId];
      return thread instanceof Error ? Promise.reject(thread) : Promise.resolve(thread);
    }),
    close: vi.fn(),
  };
}

/** Each role's address and the code of its problem, or null. */
function problemCodes(result: RoleCheck) {
  return result.roles.map(({ address }) => [
    address,
    result.problems.find(({ subject }) => subject === address)?.code ?? null,
  ]);
}

describe("role check", () => {
  it("reports Claude roles from their transcripts and never contacts Codex", async () => {
    const layout = loadLayout(makeFixture().root);
    const input = registry((draft) => {
      draft.roles[`${GAME}/art`] = { conversations: { codex: ART_CODEX }, ownership: "active" };
    });
    const env = { CODEX_CONTROL_SOCKET: await socket(), HOME: home(CLAUDE_TECH) };

    expect(await roleCheck(env, layout, input, [GAME])).toEqual({
      ok: false,
      problems: [
        {
          code: "role-unbound",
          message: `${GAME}/art: the role has no conversation on its harness`,
          subject: `${GAME}/art`,
        },
        {
          code: "role-unregistered",
          message: `${GAME}/gameplay: the registry has no entry for the role`,
          subject: `${GAME}/gameplay`,
        },
      ],
      revision: 7,
      roles: [
        {
          address: `${GAME}/art`,
          bound: false,
          conversation: null,
          exists: null,
          harness: "claude",
          socket: null,
        },
        {
          address: `${GAME}/gameplay`,
          bound: false,
          conversation: null,
          exists: null,
          harness: null,
          socket: null,
        },
        {
          address: `${GAME}/tech`,
          bound: true,
          conversation: CLAUDE_TECH,
          exists: true,
          harness: "claude",
          socket: null,
        },
      ],
      warnings: [],
    });
    expect(connectControl).not.toHaveBeenCalled();
  });

  it("selects every registered role in order and tells a missing transcript from an unknown one", async () => {
    const layout = loadLayout(makeFixture().root);
    const input = registry(() => {});
    const problems = async (env: NodeJS.ProcessEnv) =>
      problemCodes(await roleCheck(env, layout, input, []));

    expect(await problems({ HOME: home(CLAUDE_COORDINATOR) })).toEqual([
      [`${GAME}/tech`, "conversation-missing"],
      ["game-coordinator", null],
    ]);
    for (const env of [{}, { HOME: "relative" }, { CLAUDE_CONFIG_DIR: "relative" }]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await problems(env)).toEqual([
        [`${GAME}/tech`, "conversation-unknown"],
        ["game-coordinator", "conversation-unknown"],
      ]);
    }
    const config = home(CLAUDE_TECH);
    expect(await problems({ CLAUDE_CONFIG_DIR: join(config, ".claude"), HOME: home() })).toEqual([
      [`${GAME}/tech`, null],
      ["game-coordinator", "conversation-missing"],
    ]);
  });

  it("reads every bound Codex thread over one connection and classifies each answer", async () => {
    const layout = loadLayout(makeFixture().root);
    const input = registry((draft) => {
      draft.harness = "codex";
      draft.roles[`${GAME}/art`] = { conversations: { codex: ART_CODEX }, ownership: "active" };
      draft.roles[`${GAME}/gameplay`] = {
        conversations: { codex: GAMEPLAY_CODEX },
        ownership: "active",
      };
    });
    const path = await socket();
    const native = client({
      [ART_CODEX]: { thread: { id: ART_CODEX } },
      [CODEX_TECH]: { thread: { id: "00000000-0000-4000-8000-0000000000ff" } },
      [GAMEPLAY_CODEX]: new Error("thread not found"),
    });
    vi.mocked(connectControl).mockResolvedValueOnce(native);

    const result = await roleCheck({ CODEX_CONTROL_SOCKET: path }, layout, input, []);

    expect(result.ok).toBe(false);
    expect(
      result.roles.map(({ address, bound, exists, socket }) => [address, bound, exists, socket]),
    ).toEqual([
      [`${GAME}/art`, true, true, true],
      [`${GAME}/gameplay`, true, null, true],
      [`${GAME}/tech`, true, false, true],
      ["game-coordinator", false, null, null],
    ]);
    expect(problemCodes(result)).toEqual([
      [`${GAME}/art`, null],
      [`${GAME}/gameplay`, "conversation-unknown"],
      [`${GAME}/tech`, "conversation-missing"],
      ["game-coordinator", "role-unbound"],
    ]);
    expect(connectControl).toHaveBeenCalledExactlyOnceWith(expect.any(Number), path);
    expect(native.call).toHaveBeenCalledTimes(3);
    expect(native.call).toHaveBeenCalledWith("thread/read", {
      includeTurns: false,
      threadId: ART_CODEX,
    });
    expect(native.close).toHaveBeenCalledOnce();
  });

  it("reports an unavailable socket for a missing path, a regular file or a refused connection", async () => {
    const layout = loadLayout(makeFixture().root);
    const input = registry((draft) => {
      draft.harness = "codex";
    });
    const scratch = scratchDirectory("role-check-file-");
    const file = join(scratch, "control.sock");
    writeFileSync(file, "");
    const tech = async (path: string) =>
      await roleCheck({ CODEX_CONTROL_SOCKET: path }, layout, input, [`${GAME}/tech`]);
    const unavailable = {
      ok: false,
      problems: [{ code: "codex-socket-unavailable", subject: `${GAME}/tech` }],
      roles: [{ exists: null, socket: false }],
    };

    for (const path of [join(scratch, "missing.sock"), file]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await tech(path)).toMatchObject(unavailable);
    }
    expect(connectControl).not.toHaveBeenCalled();
    const path = await socket();
    expect(await tech(path)).toMatchObject(unavailable);
    expect(connectControl).toHaveBeenCalledExactlyOnceWith(expect.any(Number), path);
  });

  it("prints the report and exits 0 only when every selected role passes", async () => {
    const { root } = makeFixture();
    createRegistry(
      TEST_CLOCK,
      loadLayout(root),
      registryInput() as unknown as Omit<Registry, "revision" | "updatedAt">,
    );
    const run = async (...args: string[]) => {
      let out = "";
      let err = "";
      const io = {
        cwd: root,
        env: { HOME: home(CLAUDE_COORDINATOR) },
        err: (text: string) => {
          err += text;
        },
        out: (text: string) => {
          out += text;
        },
      };
      const code = await roleCheckCommand(io, root, args);
      const printed = JSON.parse(out) as { ok: boolean };
      return { code, err, keys: Object.keys(printed).slice(0, 2), ok: printed.ok };
    };

    const keys = ["schema", "ok"];
    expect(await run("game-coordinator")).toEqual({ code: 0, err: "", keys, ok: true });
    expect(await run()).toEqual({ code: 1, err: "", keys, ok: false });
  });
});
