// The output fields that interface 5 covers, as docs/reference/commands.md lists them, on the built
// CLI. A field that disappears fails here: raise `coordinationKitInterface` in package.json.
// COVERAGE.md names the tests of the covered fields this case leaves out.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { bare, execute } from "../lib/adapter.ts";
import { workspaces } from "../lib/cases.ts";
import { CodexSocket } from "../lib/codex-socket.ts";
import { KIT_ROOT } from "../lib/workspace.ts";

const TECH = "00000000-0000-4000-8000-0000000000a2";
const ART = "00000000-0000-4000-8000-0000000000a3";
const RESET = "00000000-0000-4000-8000-0000000000a4";
const JOINED = "00000000-0000-4000-8000-0000000000a5";
/** UUIDv5 of `coordination-kit:msg:coordination-kit/operator:interface` in the URL namespace. */
const KEYED = "61908736-69bd-5fef-89fe-c7aba8759494";

const workspace = workspaces();

/** The `fields` that `value` lacks. `NAME[].REST` needs at least one entry and REST in each. */
function missing(value: unknown, fields: readonly string[]): string[] {
  const has = (from: unknown, [name = "", ...rest]: readonly string[]): boolean => {
    const key = name.replace(/\[\]$/u, "");
    if (typeof from !== "object" || from === null || !(key in from)) {
      return false;
    }
    const next = (from as Record<string, unknown>)[key];
    if (key !== name) {
      return Array.isArray(next) && next.length > 0 && next.every((entry) => has(entry, rest));
    }
    return rest.length === 0 || has(next, rest);
  };
  return fields.filter((field) => !has(value, field.split(".")));
}

it("prints every field that interface 5 covers", async () => {
  const ws = workspace();
  const [tech, art] = [`${ws.game}/tech`, `${ws.game}/art`];
  ws.writeSessions([
    { conversation: ART, address: art, harness: "codex" },
    { conversation: TECH, address: tech, harness: "claude" },
  ]);
  const socket = await new CodexSocket(ws).listen();
  const thread = { cwd: ws.repo, name: null, parentThreadId: null, projectId: null };
  socket.on("thread/read", ({ threadId }: Record<string, unknown>) => ({
    thread: { ...thread, id: threadId, source: "cli", status: { type: "idle" } },
  }));
  socket.on("thread/loaded/list", { data: [RESET], nextCursor: null });
  ws.env.CODEX_CONTROL_SOCKET = socket.path;
  /** Run `words` and expect exit `code` and the `fields` of its JSON document. */
  const covers = async (
    words: string[],
    fields: string[],
    { code = 0, env = {} }: { code?: number; env?: Record<string, string> } = {},
  ) => {
    const command = bare(ws, ["--format=json", ...words]);
    const result = await execute({ ...command, env: { ...command.env, ...env } });
    expect(result.code, `${words.join(" ")}\n${result.stderr}`).toBe(code);
    const document = JSON.parse(result.stdout) as Record<string, unknown>;
    expect([words, missing(document, ["schema", ...fields])]).toEqual([words, []]);
    return document;
  };
  try {
    const manifest = JSON.parse(readFileSync(join(KIT_ROOT, "package.json"), "utf8")) as {
      coordinationKitInterface: number;
    };
    expect(await covers(["--version"], ["version"])).toMatchObject({
      interface: manifest.coordinationKitInterface,
    });
    expect(manifest.coordinationKitInterface).toBe(5);

    // The projects of the fixture are no Git repositories, so what is live is unknown.
    const partial = { code: 1 };
    expect(await covers(["status"], [], partial)).toMatchObject({ store: { status: "absent" } });
    const session = ["name", "harness", "conversation"];
    const inSession = (names: string[], prefix = "") => names.map((name) => `${prefix}.${name}`);
    await covers(
      ["session", "join", art, "--harness", "pi", "--conversation", JOINED],
      ["address", "items", "lost", ...inSession(session, "session")],
    );
    await covers(
      ["session", "rebind", "fixture-art", "--from", ART, "--to", RESET],
      [
        ...["harness", "session", "address", "conversation", "bound", "duplicate"],
        ...["registry.revision", "replaced.from", "replaced.revision"],
      ],
    );
    writeFileSync(join(ws.coordinator, "body.md"), "Start.\n");
    const send = ["msg", "send", "--key", "interface", "--body-file", "body.md"];
    const sent = ["duplicate", "message.state", "message.senderVerification", "wake.status"];
    expect(await covers([...send, "--session", "fixture-tech"], sent)).toMatchObject({
      message: { id: KEYED },
    });
    await covers([...send, "--from", "delivery-kit", "--to", ws.game], sent);
    const asker = { env: { CLAUDE_CODE_SESSION_ID: TECH } };
    await covers(["question", "open", "--title", "Proceed?"], [], asker);

    const list = await covers(
      ["session", "list"],
      [
        ...["revision", "root", "stateDir", "codexControlSocket"],
        ...inSession(["project", "name", "path", "instructions"], "projects[]"),
        ...["address", "project", "role", "base", "cwd", "codexNativeCwd", "claudeLaunchCwd"].map(
          (name) => `roles[].${name}`,
        ),
        "roles[].instructions",
      ],
    );
    const [listed] = (list.roles as { address: string }[]).filter(({ address }) => address === art);
    expect(
      missing(
        listed,
        inSession([...session, "lead", "clearedFrom", "codexResetFrom", "frontend"], "sessions[]"),
      ),
    ).toEqual([]);
    const checked = ["ok", "revision", "problems"];
    const finding = ["code", "message", "subject"];
    await covers(
      ["session", "check"],
      [
        ...checked,
        ...inSession(finding, "warnings[]"),
        ...inSession(
          [...session, "address", "exists", "running", "socket", "items", "lost"],
          "sessions[]",
        ),
      ],
    );
    await covers(
      ["question", "list", "--state", "pending"],
      [...inSession(["id", "address", "session", "state"], "questions[]")],
    );
    const report = [
      ...["root", "addresses", "store.status", "complete", "wakes.paused", "runner.status"],
      ...[
        "pendingQuestions[].address",
        "unread[].to",
        "work[].project",
        "problems",
        "warnings",
        "next",
      ],
      ...inSession([...session, "address", "lead", "state"], "sessions[]"),
    ];
    expect(await covers(["status"], report, partial)).toMatchObject({
      store: { status: "available" },
    });
    await covers(["wake", "pause"], ["paused"]);
    await covers(["wake", "resume"], ["paused"]);
    // The fixture's other projects have no checkouts, and this work file has a malformed decision.
    const work = join(ws.coordinator, "docs", "work");
    mkdirSync(work, { recursive: true });
    writeFileSync(
      join(work, "gc-0001.md"),
      "---\nid: gc-0001\n---\n\n## Decisions\n\n- D1: Undated.\n",
    );
    const { problems } = await covers(
      ["check"],
      ["ok", "warnings", "problems[].path", ...inSession(finding, "problems[]")],
      { code: 1 },
    );
    expect(problems).toContainEqual(expect.objectContaining({ line: 7 }));
  } finally {
    await socket.close();
  }
});
