import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../../cli.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE } from "../../core/cli/io.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import { systemGit } from "../../core/git.ts";
import { TEST_CONTEXT } from "../../core/testFixtures.ts";
import { Store, storePath } from "../../store/db.ts";
import { sha256 } from "../../store/eventCodec.ts";
import { openFileJournal } from "../../store/files/journal.ts";
import { sendMessage } from "../../store/messages/messages.ts";
import { ART, COORDINATOR, GAMEPLAY, storeFixture, TECH } from "../../store/testStore.ts";
import { UNBOUND_MESSAGE_SENDER } from "../../store/types.ts";

const ID = "00000000-0000-4000-8000-000000000301";
const TECH_ROLE = "archies-dog-walks/tech";
const ART_ROLE = "archies-dog-walks/art";

function cli(root: string, cwd: string, env: NodeJS.ProcessEnv) {
  return async (...argv: string[]) => {
    let out = "";
    let err = "";
    const code = await main(
      { cwd, env, err: (text) => (err += text), out: (text) => (out += text) },
      ["--root", root, ...argv],
    );
    let json: Record<string, unknown> | null = null;
    try {
      json = JSON.parse(out) as Record<string, unknown>;
    } catch {
      // Help and usage text are not JSON.
    }
    return { code, err, json, out };
  };
}

describe("store compaction plan", () => {
  it("requires active filesystem authority and refuses apply arguments", async () => {
    const { base, layout, root } = storeFixture();
    const run = cli(root, base, {});
    expect(await run("store", "compaction", "plan")).toMatchObject({
      code: EXIT_INVALID,
      err: "coordination-kit: compaction-file-authority-required\n",
    });
    expect(await run("store", "compaction", "plan", "--apply")).toMatchObject({
      code: EXIT_USAGE,
    });
    expect(existsSync(storePath(layout))).toBe(false);
  });

  it("reports the selected journal head without writing files or exposing a body", async () => {
    const { base, layout, root } = storeFixture();
    const store = Store.forLayout(TEST_CONTEXT, layout);
    try {
      sendMessage(
        store,
        { nativeId: COORDINATOR, role: "game-coordinator" },
        { body: "Private fixture original", id: ID, intent: "queue", to: TECH_ROLE },
      );
    } finally {
      store.close();
    }
    const target = storePath(layout);
    const journal = openFileJournal(target);
    const before = journal.snapshot();
    const { hash, seq } = before.events.at(-1)!;
    const paths = readdirSync(target, { recursive: true }).sort();
    const result = await cli(root, base, {})("store", "compaction", "plan");
    expect(result).toMatchObject({
      code: EXIT_OK,
      json: {
        diskSavingsBytes: null,
        head: { hash, seq },
        kind: "file-compaction-plan",
        schema: 1,
        window: 100,
      },
    });
    expect(result.out).not.toContain("Private fixture original");
    expect(journal.snapshot()).toEqual(before);
    expect(readdirSync(target, { recursive: true }).sort()).toEqual(paths);
  });
});

describe("store message commands", () => {
  it("transfers a collected retained original to its pending decision without closing that decision", async () => {
    const { base, root } = storeFixture();
    const coordinator = cli(root, base, { CLAUDE_CODE_SESSION_ID: COORDINATOR });
    const tech = cli(root, base, { CLAUDE_CODE_SESSION_ID: TECH });
    const addressed = cli(root, base, {});
    const question = "q-transfer-fixture";
    expect(
      (
        await coordinator(
          "msg",
          "send",
          ID,
          "--to",
          TECH_ROLE,
          "--body",
          "Resolve the policy choice.",
        )
      ).code,
    ).toBe(EXIT_OK);
    expect((await addressed("msg", "inbox", "--role", TECH_ROLE, "--include-body")).code).toBe(
      EXIT_OK,
    );
    expect(
      (await tech("msg", "retain", ID, "--reason", "Waiting to record the choice", "--next-review"))
        .code,
    ).toBe(EXIT_OK);
    const transfer = [
      "msg",
      "transfer",
      ID,
      "--to",
      `question:${question}`,
      "--evidence",
      "recorded:policy-choice",
    ];
    expect(await addressed(...transfer, "--role", TECH_ROLE)).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("message-transfer-target-not-live"),
    });
    expect(
      (await tech("question", "open", question, "--title", "Which policy applies?")).code,
    ).toBe(EXIT_OK);
    systemGit({})(root, ["config", "--local", "coordination-kit.role", TECH_ROLE]);
    expect(await addressed(...transfer)).toMatchObject({
      code: EXIT_OK,
      json: {
        duplicate: false,
        message: {
          state: "handled",
          transfer: { kind: "question", owner: TECH_ROLE, ref: question },
        },
      },
    });
    expect(await addressed(...transfer, "--role", TECH_ROLE)).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: true },
    });
    expect((await tech("question", "list", "--state", "pending")).out).toContain(question);
  });

  it("keeps an unwoken unblock in the normal unread projection with no coordinator alert", async () => {
    const { base, root } = storeFixture();
    const tech = cli(root, base, { CLAUDE_CODE_SESSION_ID: TECH });
    const coordinator = cli(root, base, { CLAUDE_CODE_SESSION_ID: COORDINATOR });
    const original = await tech(
      "msg",
      "send",
      ID,
      "--to",
      ART_ROLE,
      "--body",
      "Private transfer details.",
      "--intent",
      "unblock",
      "--link",
      "work=ck-0031",
    );
    expect(original).toMatchObject({
      code: EXIT_OK,
      json: { message: { deliveredAt: null, id: ID, state: "sent" }, wake: { status: "failed" } },
    });
    expect(original.json).not.toHaveProperty("attention");
    expect(await coordinator("msg", "inbox", "--peek")).toMatchObject({
      code: EXIT_OK,
      json: { count: 0 },
    });
    const art = cli(root, base, { CODEX_THREAD_ID: ART });
    expect(await art("msg", "inbox", "--peek")).toMatchObject({
      json: { count: 1, unread: [{ id: ID, wake: { outcome: "failed" } }] },
    });
    expect((await art("msg", "inbox", "--include-body")).json).toMatchObject({
      delivered: 1,
      messages: [{ body: "Private transfer details.", id: ID, state: "delivered" }],
    });
  });

  it("reports empty history and export without creating a store", async () => {
    const { base, root } = storeFixture();
    const run = cli(root, base, {});
    expect(await run("msg", "status", ID)).toMatchObject({
      code: EXIT_INVALID,
      err: "coordination-kit: missing\n",
    });
    expect(await run("msg", "history")).toMatchObject({
      code: EXIT_OK,
      json: { events: [], schema: 1 },
    });
    expect(await run("store", "export", "--since", "2000-01-01T00:00:00Z")).toMatchObject({
      code: EXIT_OK,
      json: { closes: [], messages: [], schema: 1 },
    });
    expect(existsSync(storePath(loadLayout(root)))).toBe(false);
  });

  it("runs send, inbox, done, status, history, export and rebuild with JSON output", async () => {
    const { base, root } = storeFixture();
    writeFileSync(join(base, "body.txt"), "Exact body.\n\n");
    const coordinator = cli(root, base, { CLAUDE_CODE_SESSION_ID: COORDINATOR });
    const tech = cli(root, base, { CLAUDE_CODE_SESSION_ID: TECH });

    const sent = await coordinator(
      "msg",
      "send",
      ID,
      "--to",
      TECH_ROLE,
      "--body-file",
      "body.txt",
      "--link",
      "work=ck-0017",
    );
    expect(sent.code, sent.err).toBe(EXIT_OK);
    expect(sent.json).toMatchObject({
      duplicate: false,
      message: {
        from: "game-coordinator",
        id: ID,
        links: [{ kind: "work", ref: "ck-0017" }],
        state: "sent",
        to: TECH_ROLE,
      },
      schema: 1,
      wake: { status: "accepted" },
    });
    expect(sent.out).not.toContain("Exact body.");
    const repeated = await coordinator(
      "msg",
      "send",
      ID,
      "--to",
      TECH_ROLE,
      "--body-file",
      "body.txt",
      "--link",
      "work=ck-0017",
    );
    expect(repeated.json).toMatchObject({ duplicate: true, wake: { status: "coalesced" } });
    const generated = await coordinator(
      "msg",
      "send",
      "--to",
      TECH_ROLE,
      "--body",
      "Inline.",
      "--intent",
      "unblock",
    );
    const generatedId = (generated.json?.message as { id: string }).id;
    const { wake } = (sent.json?.wake as { evidence: { wake: string } }).evidence;
    expect(generatedId).toMatch(/^[0-9a-f-]{36}$/);
    expect(generatedId).not.toBe(ID);
    expect(wake).toMatch(/^[0-9a-f-]{36}$/);
    expect(generated.json).toMatchObject({
      duplicate: false,
      message: { id: generatedId, state: "sent" },
      wake: {
        evidence: { nextAction: "collect-at-safe-boundary", outcome: "coalesced", wake },
        status: "coalesced",
      },
    });

    const passive = await tech("msg", "inbox", "--peek");
    expect(passive.code, passive.err).toBe(EXIT_OK);
    expect(passive.json).toMatchObject({
      count: 2,
      role: TECH_ROLE,
      unread: [
        { id: ID, wake: { nextAction: "collect-at-safe-boundary", outcome: "accepted" } },
        { id: generatedId, wake: { outcome: "coalesced", wake } },
      ],
    });
    const inbox = await tech("msg", "inbox", "--include-body");
    expect(inbox.code, inbox.err).toBe(EXIT_OK);
    expect(inbox.json).toMatchObject({ count: 2, delivered: 2, role: TECH_ROLE, schema: 1 });
    expect((inbox.json?.messages as { body: string }[])[0]?.body).toBe("Exact body.\n\n");

    const done = await tech(
      "msg",
      "done",
      ID,
      "--work",
      "ck-0017",
      "--evidence",
      "commit:abc",
      "--evidence",
      "commit:def",
    );
    expect(done.code, done.err).toBe(EXIT_OK);
    expect(done.json).toMatchObject({
      duplicate: false,
      message: { evidence: ["commit:abc", "commit:def"], state: "handled", work: "ck-0017" },
    });

    const status = await coordinator("msg", "status", ID);
    expect(status.json).toMatchObject({ message: { id: ID, state: "handled" }, schema: 1 });
    expect(status.json?.message).not.toHaveProperty("body");
    const history = await tech("msg", "history", "--role", TECH_ROLE);
    expect((history.json?.events as { kind: string }[]).map((event) => event.kind)).toEqual([
      "msg.sent",
      "msg.sent",
      "inbox.read",
      "msg.closed",
    ]);
    const exported = await tech("store", "export", "--since", "2000-01-01T00:00:00Z");
    expect((exported.json?.messages as unknown[]).length).toBe(2);
    expect((exported.json?.closes as unknown[]).length).toBe(1);
    const rebuilt = await tech("store", "rebuild");
    expect(rebuilt.json).toMatchObject({ events: expect.any(Number), schema: 1, verified: true });
  });

  it("atomically supersedes exact originals with shared evidence and supports safe retries", async () => {
    const { base, layout, root } = storeFixture();
    Store.forLayout(TEST_CONTEXT, layout).close();
    const command = cli(root, base, {});
    const other = "00000000-0000-4000-8000-0000000000f1";
    const successor = "00000000-0000-4000-8000-0000000000f2";
    const missing = "00000000-0000-4000-8000-0000000000f3";
    for (const id of [ID, other, successor]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await command("msg", "send", id, "--to", TECH_ROLE, "--body", id)).toMatchObject({
        code: EXIT_OK,
      });
    }
    const done = [
      "msg",
      "done",
      ID,
      "--role",
      TECH_ROLE,
      "--superseded-by",
      successor,
      "--evidence",
      "decision:batch-approval",
      "--also",
      other,
    ];
    expect((await command(...done, "--also", missing)).code).not.toBe(EXIT_OK);
    expect((await command("msg", "status", ID)).json).toMatchObject({
      message: { state: "sent" },
    });
    expect((await command("msg", "status", other)).json).toMatchObject({
      message: { state: "sent" },
    });
    expect((await command(...done)).json).toMatchObject({
      schema: 1,
      results: [ID, other].map((id) => ({
        duplicate: false,
        message: {
          id,
          state: "superseded",
          supersededBy: successor,
          evidence: ["decision:batch-approval"],
        },
      })),
    });
    expect((await command(...done)).json).toMatchObject({
      results: [{ duplicate: true }, { duplicate: true }],
    });
  });

  it("links one collected original to its recipient’s exact question and user answer across rebuilds", async () => {
    const { base, layout, root } = storeFixture();
    Store.forLayout(TEST_CONTEXT, layout).close();

    const claimedId = "00000000-0000-4000-8000-0000000000ff";
    const recipientRole = "archies-dog-walks/gameplay";
    const stranger = cli(root, base, {
      CLAUDE_CODE_SESSION_ID: claimedId,
    });
    const recipient = cli(root, base, { CLAUDE_CODE_SESSION_ID: GAMEPLAY });
    const args = ["msg", "send", ID, "--to", recipientRole, "--body", "Original."];
    expect(await stranger(...args, "--intent", "unblock", "--worker", "claimed")).toMatchObject({
      code: EXIT_OK,
      json: {
        duplicate: false,
        message: {
          from: UNBOUND_MESSAGE_SENDER,
          intent: "queue",
          senderVerification: "unverified",
          worker: null,
        },
        wake: { status: "guarded" },
      },
    });
    expect(await cli(root, base, {})(...args)).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: true },
    });
    expect(await stranger("msg", "status", ID, "--include-body")).toMatchObject({
      code: EXIT_OK,
      json: { message: { body: "Original.", senderVerification: "unverified" } },
    });
    expect(await stranger("msg", "done", ID)).toMatchObject({ code: EXIT_INVALID });
    const opened = Store.forLayout(TEST_CONTEXT, layout);
    try {
      expect(opened.eventByKey(`msg.sent:${ID}`)?.actor).toEqual({
        nativeId: null,
        role: UNBOUND_MESSAGE_SENDER,
      });
      expect(opened.rebuild()).toMatchObject({ events: expect.any(Number) });
    } finally {
      opened.close();
    }
    const options = [
      { label: "Inspect", description: "Read logs only. Do not edit files." },
      { label: "Decline", description: "Leave logs untouched." },
    ];
    const prompt = [
      "question",
      "open",
      "q-original",
      "--title",
      "Inspect logs?",
      ...options.flatMap((option) => ["--option-json", JSON.stringify(option)]),
      "--message",
      ID,
    ];
    expect(await recipient(...prompt)).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("message-collect-required"),
    });
    expect(await recipient(...prompt, "--role", ART_ROLE)).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("not-recipient"),
    });
    expect(await recipient("msg", "inbox", "--include-body")).toMatchObject({
      code: EXIT_OK,
      json: {
        delivered: 1,
        messages: [
          {
            body: "Original.",
            from: UNBOUND_MESSAGE_SENDER,
            state: "delivered",
          },
        ],
      },
    });
    expect((await recipient("msg", "decide", ID)).code).toBe(EXIT_USAGE);
    const message = { id: ID, bodySha256: sha256("Original.") };
    expect(await recipient(...prompt)).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: false, question: { message, title: "Inspect logs?" } },
    });
    expect(await recipient(...prompt)).toMatchObject({ code: EXIT_OK, json: { duplicate: true } });
    const done = ["msg", "done", ID, "--question", "q-original"];
    expect(await recipient(...done)).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("message-question-user-answer-required"),
    });
    const other = "00000000-0000-4000-8000-000000000302";
    expect((await stranger(...args.map((value) => (value === ID ? other : value)))).code).toBe(
      EXIT_OK,
    );
    expect((await recipient("msg", "inbox")).code).toBe(EXIT_OK);
    expect(await recipient(...prompt.slice(0, -1), other)).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("id-conflict"),
    });
    const answer = ["question", "answer", "q-original", "--text", "Inspect logs only."];
    expect(await recipient(...answer)).toMatchObject({
      code: EXIT_OK,
      json: { question: { message, answer: { by: "user", text: "Inspect logs only." } } },
    });
    expect(await recipient(...answer)).toMatchObject({ code: EXIT_OK, json: { duplicate: true } });
    expect(await recipient("msg", "done", other, "--question", "q-original")).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("message-question-mismatch"),
    });
    const replay = Store.forLayout(TEST_CONTEXT, layout);
    try {
      expect(replay.rebuild()).toEqual(replay.verify());
      expect(replay.event("question.opened:q-original")?.payload.message).toEqual(message);
    } finally {
      replay.close();
    }
    expect((await recipient("question", "list", "--state", "answered")).json).toMatchObject({
      questions: [
        {
          id: "q-original",
          message,
          title: "Inspect logs?",
          options,
          answer: { by: "user", text: "Inspect logs only." },
        },
      ],
    });
    expect((await recipient("msg", "status", ID, "--include-body")).json).toMatchObject({
      message: { body: "Original.", state: "delivered" },
    });
    expect(await recipient(...done)).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: false, message: { state: "handled", evidence: ["question:q-original"] } },
    });
    expect(await recipient(...done)).toMatchObject({ code: EXIT_OK, json: { duplicate: true } });
    expect(await recipient(...prompt)).toMatchObject({ code: EXIT_OK, json: { duplicate: true } });
    expect(await recipient("msg", "inbox", "--include-body")).toMatchObject({
      json: { messages: [{ id: other, body: "Original.", state: "delivered" }] },
    });
    const status = await stranger("msg", "status", ID, "--include-body");
    expect(status.json).toMatchObject({ message: { body: "Original." } });
    expect(status.out).not.toContain("Inspect logs");
  });

  it("requires a role choice for ambiguous callers and accepts address-only dispositions", async () => {
    const { base, layout, root } = storeFixture();
    Store.forLayout(TEST_CONTEXT, layout).close();
    const mixed = cli(root, base, { CLAUDE_CODE_SESSION_ID: COORDINATOR, CODEX_THREAD_ID: ART });
    const args = ["msg", "send", ID, "--to", TECH_ROLE, "--body", "Trusted original."];
    expect(await mixed(...args)).toMatchObject({
      code: EXIT_INVALID,
      err: "coordination-kit: caller-ambiguous\n",
    });
    expect(await mixed(...args, "--role", ART_ROLE, "--native-id", ART)).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("invalid_store_options (msg send)"),
    });
    expect(await mixed(...args, "--role", ART_ROLE, "--worker", "fixture")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("invalid_store_options (msg send)"),
    });
    expect(await mixed(...args, "--role", ART_ROLE)).toMatchObject({
      code: EXIT_OK,
      json: { message: { from: ART_ROLE, senderVerification: "unverified" } },
    });
    expect(await mixed("msg", "inbox", "--peek")).toMatchObject({
      code: EXIT_INVALID,
      err: "coordination-kit: caller-ambiguous\n",
    });

    systemGit({})(root, ["config", "--local", "coordination-kit.role", TECH_ROLE]);
    expect(await mixed("msg", "inbox", "--peek")).toMatchObject({
      code: EXIT_OK,
      json: { role: TECH_ROLE, unread: [{ id: ID }] },
    });
    expect(await mixed("msg", "inbox", "--peek", "--role", ART_ROLE)).toMatchObject({
      code: EXIT_OK,
      json: { role: ART_ROLE, unread: [] },
    });
    expect(await mixed("msg", "inbox", "--peek", "--native-id", ART)).toMatchObject({
      code: EXIT_OK,
      json: { role: ART_ROLE, unread: [] },
    });

    const art = cli(root, base, { CODEX_THREAD_ID: ART });
    expect(await art("msg", "inbox", "--peek", "--worker", "fixture")).toMatchObject({
      code: EXIT_OK,
      json: { role: ART_ROLE, unread: [] },
    });
    const retain = [
      "msg",
      "retain",
      ID,
      "--reason",
      "Awaiting follow-up",
      "--next-boundary",
      "Next review",
    ];
    expect(await mixed(...retain)).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: false, message: { state: "retained" } },
    });
    expect(await mixed(...retain)).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: true },
    });
    const opened = Store.forLayout(TEST_CONTEXT, layout);
    try {
      expect(opened.event(`msg.collected-local:${ID}`)?.actor).toEqual({
        nativeId: null,
        role: TECH_ROLE,
      });
      expect(opened.rebuild()).toEqual(opened.verify());
    } finally {
      opened.close();
    }

    expect(
      await mixed("question", "open", "q-local", "--message", ID, "--title", "Proceed?"),
    ).toMatchObject({ code: EXIT_OK, json: { question: { role: TECH_ROLE } } });
    expect((await mixed("question", "cancel", "q-local", "--reason", "Withdrawn")).code).toBe(
      EXIT_OK,
    );
    expect(await mixed("msg", "done", ID, "--question", "q-local")).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("message-question-user-answer-required"),
    });
    expect(await mixed("msg", "done", ID)).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: false, message: { state: "handled" } },
    });
  });

  it("infers a sole configured role without a native session", async () => {
    const { root } = storeFixture();
    const git = systemGit({});
    const project = join(root, "single-app");
    mkdirSync(project);
    git(project, ["init", "-q", "--initial-branch=main"]);
    const run = cli(project, project, {});
    expect(await run("init")).toMatchObject({ code: EXIT_OK });
    expect(await run("msg", "send", ID, "--to", "maintainer", "--body", "Local.")).toMatchObject({
      code: EXIT_OK,
      json: { message: { from: "maintainer", senderVerification: "unverified" } },
    });
    expect(await run("msg", "inbox", "--peek", "--worker", "fixture")).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("caller-unidentified"),
    });
    expect(await run("msg", "inbox")).toMatchObject({
      code: EXIT_OK,
      json: { role: "maintainer", messages: [{ id: ID, state: "delivered" }] },
    });
    expect(await run("msg", "done", ID)).toMatchObject({
      code: EXIT_OK,
      json: { message: { state: "handled" } },
    });
  });

  it("refuses an unidentified inbox, a non-recipient close, a secret body and an unknown recipient", async () => {
    const { base, root } = storeFixture();
    const coordinator = cli(root, base, { CLAUDE_CODE_SESSION_ID: COORDINATOR });
    expect(await cli(root, base, {})("msg", "inbox")).toMatchObject({
      code: EXIT_INVALID,
      err: "coordination-kit: caller-unidentified\n",
    });
    await coordinator("msg", "send", ID, "--to", TECH_ROLE, "--body", "x");
    expect(await coordinator("msg", "done", ID)).toMatchObject({
      code: EXIT_INVALID,
      err: "coordination-kit: not-recipient\n",
    });
    writeFileSync(join(base, "key.txt"), ["-----BEGIN RSA", "PRIVATE KEY-----"].join(" "));
    expect(
      await cli(root, base, {})("msg", "send", "--to", TECH_ROLE, "--body-file", "key.txt"),
    ).toMatchObject({
      code: EXIT_INVALID,
      err: "coordination-kit: secret-shaped-body\n",
    });
    expect(
      await cli(root, base, {})("msg", "send", "--to", "kits/unknown", "--body", "x"),
    ).toMatchObject({
      code: EXIT_INVALID,
      err: "coordination-kit: recipient-unregistered\n",
    });
    expect(
      await coordinator("msg", "status", "00000000-0000-4000-8000-000000000999"),
    ).toMatchObject({
      code: EXIT_INVALID,
      err: "coordination-kit: missing\n",
    });
  });

  it("reads exact bodies with or without an identity without recording delivery", async () => {
    const { base, root } = storeFixture();
    const tech = cli(root, base, { CLAUDE_CODE_SESSION_ID: TECH });
    const art = cli(root, base, { CODEX_THREAD_ID: ART });
    const coordinator = cli(root, base, { CLAUDE_CODE_SESSION_ID: COORDINATOR });
    const gameplay = cli(root, base, { CLAUDE_CODE_SESSION_ID: GAMEPLAY });
    const reader = cli(root, base, {});
    const original = "Exact body.\n\n";
    expect((await tech("msg", "send", ID, "--to", ART_ROLE, "--body", original)).code).toBe(
      EXIT_OK,
    );
    for (const run of [tech, art, coordinator, gameplay, reader]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run("msg", "status", ID, "--include-body")).toMatchObject({
        code: EXIT_OK,
        json: { message: { body: original, deliveredAt: null, id: ID, state: "sent" }, schema: 1 },
      });
    }
    expect(await reader("msg", "status", ID, "--include-body", "--native-id", TECH)).toMatchObject({
      code: EXIT_OK,
      json: { message: { body: original } },
    });
    expect(await art("msg", "status", ID.slice(0, -1), "--include-body")).toMatchObject({
      code: EXIT_INVALID,
      err: "coordination-kit: missing\n",
      json: null,
    });
    expect((await reader("msg", "status", ID)).json?.message).not.toHaveProperty("body");
    expect((await reader("msg", "history")).json?.events).toEqual([
      expect.objectContaining({
        detail: expect.not.objectContaining({ body: original }),
        kind: "msg.sent",
      }),
    ]);
    expect((await reader("msg", "history", "--include-body")).json?.events).toEqual([
      expect.objectContaining({
        detail: expect.objectContaining({ body: original }),
        kind: "msg.sent",
      }),
    ]);
    expect(
      (await reader("store", "export", "--since", "2026-01-01T00:00:00Z")).json?.messages,
    ).toEqual([expect.objectContaining({ body: original, id: ID })]);
  });

  it("defaults to the next scheduled review and accepts one explicit timed or dependency boundary", async () => {
    const { base, root } = storeFixture();
    const coordinator = cli(root, base, { CLAUDE_CODE_SESSION_ID: COORDINATOR });
    const tech = cli(root, base, { CLAUDE_CODE_SESSION_ID: TECH });
    await coordinator("msg", "send", ID, "--to", TECH_ROLE, "--body", "Original.");
    const retain = (...options: string[]) =>
      tech("msg", "retain", ID, "--reason", "Waiting", ...options);
    expect(await retain("--until", "2026-11-22T13:15-05:00")).toMatchObject({
      code: EXIT_OK,
      json: { message: { retention: { nextBoundary: "2026-11-22T18:15:00.000Z" } } },
    });
    expect(await retain("--until", "2026-11-22T18:15Z")).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: true },
    });
    expect(await retain()).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: false, message: { retention: { nextBoundary: "Next scheduled review" } } },
    });
    expect(await retain("--next-review")).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: true },
    });
    expect(await retain("--next-boundary", "  After the checked capture  ")).toMatchObject({
      code: EXIT_OK,
      json: { message: { retention: { nextBoundary: "  After the checked capture  " } } },
    });
    expect(await retain("--until", "2026-11-22T18:15")).toMatchObject({ code: EXIT_USAGE });
    expect(await retain("--until", "2026-09-31T18:15Z")).toMatchObject({ code: EXIT_USAGE });
    expect(await retain("--next-review", "--next-boundary", "Waiting")).toMatchObject({
      code: EXIT_USAGE,
    });
    expect(await retain("--next-review", "--until", "2026-11-22T18:15Z")).toMatchObject({
      code: EXIT_USAGE,
    });
  });

  it("requires an explicit retention boundary in a workspace without scheduled reviews", async () => {
    const { base, layout, root } = storeFixture();
    const config = JSON.parse(readFileSync(layout.configFile, "utf8")) as object;
    writeFileSync(layout.configFile, JSON.stringify({ ...config, wakeMinutes: [] }));
    const coordinator = cli(root, base, { CLAUDE_CODE_SESSION_ID: COORDINATOR });
    const tech = cli(root, base, { CLAUDE_CODE_SESSION_ID: TECH });
    await coordinator("msg", "send", ID, "--to", TECH_ROLE, "--body", "Original.");
    const retain = ["msg", "retain", ID, "--reason", "Waiting"];
    expect(await tech(...retain)).toMatchObject({ code: EXIT_USAGE });
    expect(await tech(...retain, "--next-boundary", "After owner review")).toMatchObject({
      code: EXIT_OK,
      json: { message: { retention: { nextBoundary: "After owner review" } } },
    });
  });

  it("keeps recipient retention evidence on exact metadata reads and replay", async () => {
    const { base, root } = storeFixture();
    const coordinator = cli(root, base, { CLAUDE_CODE_SESSION_ID: COORDINATOR });
    const tech = cli(root, base, { CLAUDE_CODE_SESSION_ID: TECH });
    const reader = cli(root, base, {});
    const retain = ["msg", "retain", ID, "--reason", "Deferred", "--next-review"];
    const refs = ["artifact:owner-disposition.json", "commit:abc"] as const;
    await coordinator("msg", "send", ID, "--to", TECH_ROLE, "--body", "Original.");

    expect(await coordinator(...retain, "--evidence", refs[0])).toMatchObject({
      code: EXIT_INVALID,
      err: "coordination-kit: not-recipient\n",
    });
    expect(await tech(...retain)).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: false, message: { evidence: [], state: "retained" } },
    });
    expect(await tech(...retain, "--evidence", refs[0], "--evidence", refs[1])).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: false, message: { evidence: refs, state: "retained" } },
    });
    expect(
      await tech(...retain, "--evidence", refs[1], "--evidence", refs[0], "--evidence", refs[1]),
    ).toMatchObject({ code: EXIT_OK, json: { duplicate: true } });
    expect(await tech(...retain, "--evidence", "invalid reference")).toMatchObject({
      code: EXIT_INVALID,
      err: "coordination-kit: invalid-evidence\n",
    });
    expect(
      await tech("msg", "retain", ID, "--reason", "Still deferred", "--next-review"),
    ).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: false, message: { evidence: refs, state: "retained" } },
    });
    expect(await tech("store", "rebuild")).toMatchObject({
      code: EXIT_OK,
      json: { verified: true },
    });
    const status = await reader("msg", "status", ID);
    expect(status).toMatchObject({
      code: EXIT_OK,
      json: { message: { evidence: refs, id: ID, state: "retained" } },
    });
    expect(status.json?.message).not.toHaveProperty("body");
  });

  it("rejects malformed options as usage errors", async () => {
    const { base, root } = storeFixture();
    const run = cli(root, base, { CLAUDE_CODE_SESSION_ID: COORDINATOR });
    for (const argv of [
      ["msg", "send", "--body", "x"],
      ["msg", "send", "--to", TECH_ROLE],
      ["msg", "send", "--to", TECH_ROLE, "--body", "x", "--body-file", "f"],
      ["msg", "send", "--to", TECH_ROLE, "--to", TECH_ROLE, "--body", "x"],
      ["msg", "send", "--to", TECH_ROLE, "--body", "x", "--link", "work"],
      ["msg", "send", "--to", TECH_ROLE, "--body", "x", "--intent", "later"],
      ["msg", "done"],
      ["msg", "done", ID, ID],
      ["msg", "retain", ID],
      ["msg", "status", ID, "--native-id", COORDINATOR],
      ["msg", "history", "--since", "yesterday"],
      ["msg", "history", "--limit", "0"],
      ["store", "import", "--dry-run"],
      ["store", "export"],
      ["msg", "inbox", "extra"],
      ["msg", "inbox", "--peek", "--include-body"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await run(...argv)).code, argv.join(" ")).toBe(EXIT_USAGE);
    }
  });

  it("lists the store verbs in help with their positional IDs", async () => {
    const { base, root } = storeFixture();
    const command = cli(root, base, {});
    const help = await command("msg", "--help");
    expect(help.out).toContain(
      "msg done ID [--work WORK_ID] [--superseded-by ID] [--question SAFE_ID] [--evidence REF ...]",
    );
    expect(help.out).toContain(
      "msg retain ID --reason TEXT --next-boundary TEXT [--owner ROLE] [--evidence REF ...]",
    );
    expect(help.out).toContain(
      "msg retain ID --reason TEXT --until ISO_TIMESTAMP [--owner ROLE] [--evidence REF ...]",
    );
    expect(help.out).toContain(
      "msg retain ID --reason TEXT [--next-review] [--owner ROLE] [--evidence REF ...]",
    );
    expect(help.out).not.toContain("msg decide");
    expect(help.out).toContain("msg status ID --include-body");
    expect((await command("msg", "send", "--help")).out).toContain(
      "msg send [UUID] --to ROLE --body-file FILE [--intent queue|unblock] [--link KIND=REF ...]",
    );
    expect(help.out).toContain("msg inbox [--include-body] [--all]");
    expect(help.out).toContain("msg inbox --peek");
    const store = await command("store", "--help");
    expect(store.out).toContain("store import --approval-ledger FILE [--dry-run]");
    expect(store.out).toContain("store retire [--dry-run]");
  });
});
