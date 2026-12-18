import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../../cli.ts";
import { OPERATOR } from "../../core/address.ts";
import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../../core/cli/io.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import { TEST_CONTEXT } from "../../core/testFixtures.ts";
import { Store, storePath } from "../../store/db.ts";
import { sha256 } from "../../store/eventCodec.ts";
import { keyedMessageId } from "../../store/messages/service.ts";
import { ART, COORDINATOR, GAMEPLAY, storeFixture, TECH } from "../../store/testStore.ts";

const TECH_ROLE = "archies-dog-walks/tech";
const ART_ROLE = "archies-dog-walks/art";
const ID = keyedMessageId("game-coordinator", "review");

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

/** A store fixture that also registers the single-role `delivery-kit`. */
function kitFixture() {
  return storeFixture((roles) => {
    roles["delivery-kit"] = {
      conversations: {},
      ownership: "active",
    };
  });
}

describe("msg send", () => {
  it("derives the ID from the sender and key, so a retry returns the first original", async () => {
    const { base, root } = kitFixture();
    writeFileSync(join(base, "body.txt"), "Run complete.\n");
    writeFileSync(join(base, "changed.txt"), "Changed.\n");
    const shell = cli(root, base, {});
    const send = ["msg", "send", "--from", "delivery-kit", "--key", "run-1", "--to", TECH_ROLE];
    const id = keyedMessageId("delivery-kit", "run-1");
    const first = await shell(...send, "--body-file", "body.txt");
    expect(first).toMatchObject({
      code: EXIT_OK,
      err: "",
      json: {
        duplicate: false,
        message: { from: "delivery-kit", id, senderVerification: "declared", to: TECH_ROLE },
      },
    });
    // The first write wins: a retry with another body returns the stored original.
    expect(await shell(...send, "--body-file", "changed.txt")).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: true, message: { bodySha256: sha256("Run complete.\n"), id } },
    });
    const elsewhere = ["msg", "send", "--from", "delivery-kit", "--key", "run-1", "--to", ART_ROLE];
    expect(await shell(...elsewhere, "--body", "x")).toEqual({
      code: EXIT_REFUSED,
      err: '{"error":"id-conflict"}\n',
      json: null,
      out: "",
    });
    // The same key from another sender is another message.
    const coordinator = cli(root, base, { CLAUDE_CODE_SESSION_ID: COORDINATOR });
    expect(
      await coordinator("msg", "send", "--key", "run-1", "--to", TECH_ROLE, "--body", "x"),
    ).toMatchObject({
      code: EXIT_OK,
      json: {
        duplicate: false,
        message: {
          from: "game-coordinator",
          id: keyedMessageId("game-coordinator", "run-1"),
          senderVerification: "verified",
        },
      },
    });
    const tech = cli(root, base, { CLAUDE_CODE_SESSION_ID: TECH });
    expect(await tech("msg", "inbox")).toMatchObject({
      json: {
        messages: [
          { body: "Run complete.\n", from: "delivery-kit", id },
          { body: "x", from: "game-coordinator" },
        ],
      },
    });
  });

  it("sends from the session, the operator or an explicit --from", async () => {
    const { base, layout, root } = kitFixture();
    const shell = cli(root, base, {});
    const tech = cli(root, base, { CLAUDE_CODE_SESSION_ID: TECH });
    const body = ["--to", "game-coordinator", "--body", "x"];
    expect(await shell("msg", "send", "--key", "a", ...body)).toMatchObject({
      json: {
        message: {
          from: OPERATOR,
          id: keyedMessageId(OPERATOR, "a"),
          senderVerification: "declared",
        },
      },
    });
    expect(await tech("msg", "send", "--from", TECH_ROLE, "--key", "b", ...body)).toMatchObject({
      json: { message: { from: TECH_ROLE, senderVerification: "verified" } },
    });
    expect(await tech("msg", "send", "--from", ART_ROLE, "--key", "c", ...body)).toMatchObject({
      json: { message: { from: ART_ROLE, senderVerification: "declared" } },
    });
    // An app with several roles needs APP/ROLE, or --default-role for its default role.
    expect(await shell("msg", "send", "--to", "archies-dog-walks", "--body", "x")).toMatchObject({
      code: EXIT_REFUSED,
      err:
        '{"error":"role-ambiguous","reason":"address one role as archies-dog-walks/ROLE or use ' +
        '--default-role"}\n',
    });
    const toDefault = ["msg", "send", "--default-role", "--to", "archies-dog-walks"];
    expect(await shell(...toDefault, "--body", "x")).toMatchObject({
      json: { message: { to: TECH_ROLE } },
    });
    expect(
      (await shell("msg", "send", "--default-role", "--to", TECH_ROLE, "--body", "x")).code,
    ).toBe(EXIT_USAGE);
    // Any other well-formed address is a declared sender, configured or registered or not.
    for (const from of ["art-kit", "nobody", "nobody/runner"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await shell("msg", "send", "--from", from, "--key", "d", ...body)).toMatchObject({
        code: EXIT_OK,
        json: {
          message: { from, id: keyedMessageId(from, "d"), senderVerification: "declared" },
        },
      });
    }
    // Its originals sit under its own key, not in quarantine, and history selects them.
    const records = join(storePath(layout), "roles", encodeURIComponent("nobody/runner"));
    expect(
      existsSync(
        join(records, "messages", "originals", `${keyedMessageId("nobody/runner", "d")}.json`),
      ),
    ).toBe(true);
    expect(existsSync(join(storePath(layout), "legacy", "quarantine"))).toBe(false);
    expect(await shell("msg", "history", "nobody/runner")).toMatchObject({
      json: { events: [{ actor: { role: "nobody/runner" }, kind: "msg.sent" }] },
    });
    const store = Store.forLayout(TEST_CONTEXT, layout);
    try {
      expect(store.events({ kinds: ["msg.sent"] }).map(({ actor }) => actor)).toEqual([
        { nativeId: null, role: OPERATOR },
        { nativeId: TECH, role: TECH_ROLE },
        { nativeId: null, role: ART_ROLE },
        { nativeId: null, role: OPERATOR },
        { nativeId: null, role: "art-kit" },
        { nativeId: null, role: "nobody" },
        { nativeId: null, role: "nobody/runner" },
      ]);
      expect(store.rebuild()).toEqual(store.verify());
    } finally {
      store.close();
    }
  });

  it("prints a permanent refusal as one JSON line with exit 3 and usage errors with exit 2", async () => {
    const { base, root } = kitFixture();
    const shell = cli(root, base, {});
    const refused = (code: string) => ({
      code: EXIT_REFUSED,
      err: `{"error":"${code}"}\n`,
      out: "",
    });
    writeFileSync(join(base, "key.txt"), ["-----BEGIN RSA", "PRIVATE KEY-----"].join(" "));
    writeFileSync(join(base, "binary.bin"), Buffer.from([0xff, 0xfe]));
    const toTech = ["msg", "send", "--to", TECH_ROLE];
    expect(await shell(...toTech, "--body-file", "key.txt")).toMatchObject(
      refused("secret-shaped-body"),
    );
    expect(await shell(...toTech, "--body-file", "binary.bin")).toMatchObject(
      refused("invalid-body-encoding"),
    );
    expect(await shell("msg", "send", "--to", "kits/unknown", "--body", "x")).toMatchObject(
      refused("recipient-unregistered"),
    );
    for (const from of [
      OPERATOR,
      "coordination-kit/watchdog",
      "coordination-kit",
      "archies-dog-walks",
      "archies-dog-walks/unknown",
      "art-kit/role",
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await shell(...toTech, "--from", from, "--body", "x")).toMatchObject(
        refused("sender-invalid"),
      );
    }
    const stranger = cli(root, base, {
      CLAUDE_CODE_SESSION_ID: "00000000-0000-4000-8000-0000000000ff",
    });
    expect(await stranger(...toTech, "--body", "x")).toMatchObject(refused("caller-unbound"));
    const mixed = cli(root, base, { CLAUDE_CODE_SESSION_ID: COORDINATOR, CODEX_THREAD_ID: ART });
    expect(await mixed(...toTech, "--body", "x")).toMatchObject(refused("caller-ambiguous"));
    for (const argv of [
      ["--to", TECH_ROLE, "--body-file", "absent.txt"],
      ["--to", TECH_ROLE, "--body-file", "."],
      ["--to", "Bad Role", "--body", "x"],
      ["--to", TECH_ROLE, "--from", "a/b/c", "--body", "x"],
      ["--to", TECH_ROLE, "--key", "bad key", "--body", "x"],
      ["--to", TECH_ROLE, "--key", "k".repeat(257), "--body", "x"],
      ["--to", TECH_ROLE, "--body", "x", "--role", ART_ROLE],
      ["--to", TECH_ROLE, "--body", "x", "--native-id", ART],
      ["--to", TECH_ROLE, "--body", "x", "--worker", "fixture"],
      ["--to", TECH_ROLE, "--body", "x", "--intent", "unblock"],
      ["--to", TECH_ROLE, "--body", "x", "--id", ID],
      [ID, "--to", TECH_ROLE, "--body", "x"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const result = await shell("msg", "send", ...argv);
      expect(result, argv.join(" ")).toMatchObject({ code: EXIT_USAGE, out: "" });
      expect(result.err).toMatch(
        /^coordination-kit: [^\n]+\nHint: run coordination-kit msg send --help\n$/,
      );
    }
  });
});

describe("store message commands", () => {
  it("continues a collected original in its pending decision without closing that decision", async () => {
    const { base, root } = storeFixture();
    const coordinator = cli(root, base, { CLAUDE_CODE_SESSION_ID: COORDINATOR });
    const tech = cli(root, base, { CLAUDE_CODE_SESSION_ID: TECH });
    const question = "q-transfer-fixture";
    const sent = await coordinator(
      "msg",
      "send",
      "--key",
      "review",
      "--to",
      TECH_ROLE,
      "--body",
      "Resolve the policy choice.",
    );
    expect(sent.code, sent.err).toBe(EXIT_OK);
    expect((await tech("msg", "inbox")).code).toBe(EXIT_OK);
    const transfer = [
      "msg",
      "close",
      ID,
      "--continue",
      `question:${question}`,
      "--evidence",
      "recorded:policy-choice",
    ];
    expect(await tech(...transfer)).toMatchObject({
      code: EXIT_REFUSED,
      err: expect.stringContaining("message-transfer-target-not-live"),
    });
    expect(
      (await tech("question", "open", question, "--title", "Which policy applies?")).code,
    ).toBe(EXIT_OK);
    expect(await tech(...transfer)).toMatchObject({
      code: EXIT_OK,
      json: {
        duplicate: false,
        message: {
          state: "handled",
          transfer: { kind: "question", owner: TECH_ROLE, ref: question },
        },
      },
    });
    expect(await cli(root, base, {})(...transfer)).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: true },
    });
    expect((await tech("question", "list", "--state", "pending")).out).toContain(question);
  });

  it("keeps an unwoken original unread with its wake diagnostics in msg show", async () => {
    const { base, root } = storeFixture();
    const tech = cli(root, base, { CLAUDE_CODE_SESSION_ID: TECH });
    const coordinator = cli(root, base, { CLAUDE_CODE_SESSION_ID: COORDINATOR });
    const original = await tech(
      "msg",
      "send",
      "--key",
      "transfer",
      "--to",
      ART_ROLE,
      "--body",
      "Private transfer details.",
      "--link",
      "work:ck-0031",
    );
    const id = keyedMessageId(TECH_ROLE, "transfer");
    expect(original).toMatchObject({
      code: EXIT_OK,
      json: { message: { deliveredAt: null, id, state: "sent" }, wake: { status: "failed" } },
    });
    expect(await coordinator("msg", "inbox", "--peek")).toMatchObject({
      code: EXIT_OK,
      json: { count: 0 },
    });
    const art = cli(root, base, { CODEX_THREAD_ID: ART });
    expect(await art("msg", "inbox", "--peek")).toMatchObject({
      json: { count: 1, messages: [{ body: "Private transfer details.", id, state: "sent" }] },
    });
    expect((await art("msg", "show", id)).json).toMatchObject({
      firstWake: { outcome: "failed" },
      message: { body: "Private transfer details.", id },
      wake: { outcome: "failed" },
    });
    expect((await art("msg", "inbox")).json).toMatchObject({
      messages: [{ body: "Private transfer details.", id, state: "delivered" }],
    });
  });

  it("reports empty history without creating a store", async () => {
    const { base, root } = storeFixture();
    const run = cli(root, base, {});
    expect(await run("msg", "show", ID)).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"missing"}\n',
    });
    expect(await run("msg", "history")).toMatchObject({
      code: EXIT_OK,
      json: { events: [], schema: 1 },
    });
    expect(existsSync(storePath(loadLayout(root)))).toBe(false);
  });

  it("runs send, inbox, close, peek, history and rebuild with JSON output", async () => {
    const { base, root } = storeFixture();
    writeFileSync(join(base, "body.txt"), "Exact body.\n\n");
    const coordinator = cli(root, base, { CLAUDE_CODE_SESSION_ID: COORDINATOR });
    const tech = cli(root, base, { CLAUDE_CODE_SESSION_ID: TECH });
    const send = [
      "msg",
      "send",
      "--key",
      "review",
      "--to",
      TECH_ROLE,
      "--body-file",
      "body.txt",
      "--link",
      "work:ck-0017",
    ];
    const sent = await coordinator(...send);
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
    expect((await coordinator(...send)).json).toMatchObject({
      duplicate: true,
      wake: { status: "coalesced" },
    });
    const generated = await coordinator("msg", "send", "--to", TECH_ROLE, "--body", "Inline.");
    const generatedId = (generated.json?.message as { id: string }).id;
    const { wake } = (sent.json?.wake as { evidence: { wake: string } }).evidence;
    expect(generatedId).toMatch(/^[0-9a-f-]{36}$/);
    expect(generatedId).not.toBe(ID);
    expect(generated.json).toMatchObject({
      duplicate: false,
      message: { id: generatedId, state: "sent" },
      wake: {
        evidence: { nextAction: "collect-at-safe-boundary", outcome: "coalesced", wake },
        status: "coalesced",
      },
    });

    expect((await tech("msg", "inbox", "--peek")).json).toMatchObject({
      count: 2,
      messages: [
        { body: "Exact body.\n\n", id: ID, state: "sent" },
        { body: "Inline.", id: generatedId, state: "sent" },
      ],
      role: TECH_ROLE,
    });
    const inbox = await tech("msg", "inbox");
    expect(inbox.code, inbox.err).toBe(EXIT_OK);
    expect(inbox.json).toMatchObject({ count: 2, role: TECH_ROLE, schema: 1 });
    expect((inbox.json?.messages as { body: string }[])[0]?.body).toBe("Exact body.\n\n");

    const closed = await tech(
      "msg",
      "close",
      ID,
      "--work",
      "archies-dog-walks:ck-0017",
      "--evidence",
      "commit:abc",
      "--evidence",
      "commit:def",
    );
    expect(closed.code, closed.err).toBe(EXIT_OK);
    expect(closed.json).toMatchObject({
      duplicate: false,
      message: {
        evidence: ["commit:abc", "commit:def"],
        state: "handled",
        work: "archies-dog-walks:ck-0017",
      },
    });

    expect((await coordinator("msg", "show", ID)).json).toMatchObject({
      message: { body: "Exact body.\n\n", id: ID, state: "handled" },
      schema: 1,
      wake: { outcome: "accepted" },
    });
    const history = await tech("msg", "history", TECH_ROLE);
    expect((history.json?.events as { kind: string }[]).map((event) => event.kind)).toEqual([
      "msg.sent",
      "msg.sent",
      "inbox.read",
      "msg.closed",
    ]);
    expect((await tech("msg", "history", ART_ROLE)).json).toEqual({ events: [], schema: 1 });
    // --since takes the status rule: a bare date is midnight UTC; a time needs a timezone.
    const since = async (value: string) =>
      ((await tech("msg", "history", TECH_ROLE, "--since", value)).json?.events as unknown[])
        .length;
    expect(await since("2000-01-01")).toBe(4);
    expect(await since("2999-01-01")).toBe(0);
    expect(await since("2000-01-01T00:00+01:00")).toBe(4);
    expect((await tech("msg", "history", "--since", "2000-01-01T00:00")).code).toBe(EXIT_USAGE);
    // An unconfigured app's address selects the declared sender it names; an unknown role of a
    // configured app is refused.
    expect((await tech("msg", "history", "nobody")).json).toEqual({ events: [], schema: 1 });
    expect((await tech("msg", "history", "archies-dog-walks/unknown")).err).toBe(
      '{"error":"address-unknown"}\n',
    );
    const rebuilt = await tech("store", "rebuild");
    expect(rebuilt.json).toMatchObject({ events: expect.any(Number), schema: 1, verified: true });
  });

  it("atomically supersedes exact originals with shared evidence and supports safe retries", async () => {
    const { base, layout, root } = storeFixture();
    Store.forLayout(TEST_CONTEXT, layout).close();
    const operator = cli(root, base, {});
    const keys = ["first", "other", "successor"];
    const [first, other, successor] = keys.map((key) => keyedMessageId(OPERATOR, key)) as [
      string,
      string,
      string,
    ];
    for (const key of keys) {
      // eslint-disable-next-line no-await-in-loop
      const sent = await operator("msg", "send", "--key", key, "--to", TECH_ROLE, "--body", key);
      expect(sent.code, sent.err).toBe(EXIT_OK);
    }
    const close = [
      "msg",
      "close",
      first,
      "--superseded-by",
      successor,
      "--evidence",
      "decision:batch-approval",
      "--also",
      other,
    ];
    const missing = "00000000-0000-4000-8000-0000000000f3";
    const unknown = await operator(...close, "--also", missing);
    expect([unknown.code, unknown.err]).toEqual([EXIT_REFUSED, '{"error":"missing"}\n']);
    for (const id of [first, other]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await operator("msg", "show", id)).json).toMatchObject({
        message: { state: "sent" },
      });
    }
    // The operator may close any recipient's message.
    expect((await operator(...close)).json).toMatchObject({
      schema: 1,
      results: [first, other].map((id) => ({
        duplicate: false,
        message: {
          id,
          state: "superseded",
          supersededBy: successor,
          evidence: ["decision:batch-approval"],
        },
      })),
    });
    expect((await operator(...close)).json).toMatchObject({
      results: [{ duplicate: true }, { duplicate: true }],
    });
  });

  it("links one collected original to its recipient's exact question and user answer across rebuilds", async () => {
    const { base, layout, root } = storeFixture();
    Store.forLayout(TEST_CONTEXT, layout).close();
    const recipientRole = "archies-dog-walks/gameplay";
    const coordinator = cli(root, base, { CLAUDE_CODE_SESSION_ID: COORDINATOR });
    const recipient = cli(root, base, { CLAUDE_CODE_SESSION_ID: GAMEPLAY });
    const art = cli(root, base, { CODEX_THREAD_ID: ART });
    const args = ["msg", "send", "--key", "review", "--to", recipientRole, "--body", "Original."];
    expect(await coordinator(...args)).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: false, wake: { status: "guarded" } },
    });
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
      code: EXIT_REFUSED,
      err: expect.stringContaining("message-collect-required"),
    });
    expect(await art(...prompt)).toMatchObject({
      code: EXIT_REFUSED,
      err: expect.stringContaining("not-recipient"),
    });
    expect(await recipient("msg", "inbox")).toMatchObject({
      code: EXIT_OK,
      json: { messages: [{ body: "Original.", from: "game-coordinator", state: "delivered" }] },
    });
    const message = { id: ID, bodySha256: sha256("Original.") };
    expect(await recipient(...prompt)).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: false, question: { message, title: "Inspect logs?" } },
    });
    expect(await recipient(...prompt)).toMatchObject({ code: EXIT_OK, json: { duplicate: true } });
    const close = ["msg", "close", ID, "--question", "q-original"];
    expect(await recipient(...close)).toMatchObject({
      code: EXIT_REFUSED,
      err: expect.stringContaining("message-question-user-answer-required"),
    });
    const other = keyedMessageId("game-coordinator", "other");
    const followUp = ["msg", "send", "--key", "other", "--to", recipientRole, "--body", "x"];
    expect((await coordinator(...followUp)).code).toBe(EXIT_OK);
    expect((await recipient("msg", "inbox")).code).toBe(EXIT_OK);
    expect(await recipient(...prompt.slice(0, -1), other)).toMatchObject({
      code: EXIT_REFUSED,
      err: expect.stringContaining("id-conflict"),
    });
    const answer = ["question", "answer", "q-original", "--text", "Inspect logs only."];
    expect(await recipient(...answer)).toMatchObject({
      code: EXIT_OK,
      json: { question: { message, answer: { by: "user", text: "Inspect logs only." } } },
    });
    expect(await recipient(...answer)).toMatchObject({ code: EXIT_OK, json: { duplicate: true } });
    expect(await recipient("msg", "close", other, "--question", "q-original")).toMatchObject({
      code: EXIT_REFUSED,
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
    expect(await recipient(...close)).toMatchObject({
      code: EXIT_OK,
      json: { duplicate: false, message: { state: "handled", evidence: ["question:q-original"] } },
    });
    expect(await recipient(...close)).toMatchObject({ code: EXIT_OK, json: { duplicate: true } });
    expect(await recipient(...prompt)).toMatchObject({ code: EXIT_OK, json: { duplicate: true } });
    expect(await recipient("msg", "inbox")).toMatchObject({
      json: { messages: [{ id: other, body: "x", state: "delivered" }] },
    });
    const peek = await cli(root, base, {})("msg", "show", ID);
    expect(peek.json).toMatchObject({ message: { body: "Original." } });
    expect(peek.out).not.toContain("Inspect logs");
  });

  it("reads and collects only for a session, and lets the operator close", async () => {
    const { base, layout, root } = storeFixture();
    const shell = cli(root, base, {});
    const mixed = cli(root, base, { CLAUDE_CODE_SESSION_ID: COORDINATOR, CODEX_THREAD_ID: ART });
    const tech = cli(root, base, { CLAUDE_CODE_SESSION_ID: TECH });
    const coordinator = cli(root, base, { CLAUDE_CODE_SESSION_ID: COORDINATOR });
    for (const verb of [["inbox"], ["inbox", "--peek"]]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await shell("msg", ...verb)).toEqual({
        code: EXIT_REFUSED,
        err: '{"error":"session-required"}\n',
        json: null,
        out: "",
      });
      // eslint-disable-next-line no-await-in-loop
      expect(await mixed("msg", ...verb)).toMatchObject({
        code: EXIT_REFUSED,
        err: '{"error":"caller-ambiguous"}\n',
      });
    }
    // A session with --from sends as that role, declared.
    const send = ["msg", "send", "--from", ART_ROLE, "--key", "a", "--to", TECH_ROLE];
    expect(await mixed(...send, "--body", "x")).toMatchObject({
      code: EXIT_OK,
      json: { message: { from: ART_ROLE, senderVerification: "declared" } },
    });
    const id = keyedMessageId(ART_ROLE, "a");
    expect(await coordinator("msg", "close", id)).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"not-recipient"}\n',
    });
    expect((await tech("msg", "inbox")).json).toMatchObject({
      messages: [{ id, state: "delivered" }],
      role: TECH_ROLE,
    });
    expect(await shell("msg", "close", id)).toMatchObject({
      code: EXIT_OK,
      json: { message: { state: "handled" } },
    });
    expect((await tech("msg", "inbox", "--peek")).json).toMatchObject({ count: 0 });
    expect((await tech("msg", "inbox", "--peek", "--all")).json).toMatchObject({
      messages: [{ id, state: "handled" }],
    });
    const store = Store.forLayout(TEST_CONTEXT, layout);
    try {
      expect(store.events({ kinds: ["msg.closed"] }).map(({ actor }) => actor)).toEqual([
        { nativeId: null, role: OPERATOR },
      ]);
      expect(store.rebuild()).toEqual(store.verify());
    } finally {
      store.close();
    }
  });

  it("reads exact bodies with any identity without recording delivery", async () => {
    const { base, root } = storeFixture();
    const tech = cli(root, base, { CLAUDE_CODE_SESSION_ID: TECH });
    const art = cli(root, base, { CODEX_THREAD_ID: ART });
    const coordinator = cli(root, base, { CLAUDE_CODE_SESSION_ID: COORDINATOR });
    const gameplay = cli(root, base, { CLAUDE_CODE_SESSION_ID: GAMEPLAY });
    const reader = cli(root, base, {});
    const original = "Exact body.\n\n";
    const id = keyedMessageId(TECH_ROLE, "body");
    expect(
      (await tech("msg", "send", "--key", "body", "--to", ART_ROLE, "--body", original)).code,
    ).toBe(EXIT_OK);
    for (const run of [tech, art, coordinator, gameplay, reader]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run("msg", "show", id)).toMatchObject({
        code: EXIT_OK,
        json: { message: { body: original, deliveredAt: null, id, state: "sent" }, schema: 1 },
      });
    }
    expect(await art("msg", "show", id.slice(0, -1))).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"missing"}\n',
      json: null,
    });
    expect((await reader("msg", "history")).json?.events).toEqual([
      expect.objectContaining({
        detail: expect.not.objectContaining({ body: original }),
        kind: "msg.sent",
      }),
    ]);
  });

  it("rejects malformed options and retired verbs as usage errors", async () => {
    const { base, root } = storeFixture();
    const run = cli(root, base, { CLAUDE_CODE_SESSION_ID: COORDINATOR });
    for (const argv of [
      ["msg", "send", "--body", "x"],
      ["msg", "send", "--to", TECH_ROLE],
      ["msg", "send", "--to", TECH_ROLE, "--body", "x", "--body-file", "f"],
      ["msg", "send", "--to", TECH_ROLE, "--to", TECH_ROLE, "--body", "x"],
      ["msg", "send", "--to", TECH_ROLE, "--body", "x", "--link", "work"],
      ["msg", "close"],
      ["msg", "close", ID, ID],
      ["msg", "close", ID, "--role", TECH_ROLE],
      ["msg", "done", ID],
      ["msg", "status", ID],
      ["msg", "retain", ID, "--reason", "Waiting", "--next-review"],
      ["msg", "history", "--include-body"],
      ["msg", "history", "--native-id", TECH],
      ["msg", "history", "--role", TECH_ROLE],
      ["msg", "history", "Bad Role"],
      ["msg", "inbox", "--include-body"],
      ["msg", "inbox", "--role", TECH_ROLE],
      ["msg", "inbox", "--native-id", COORDINATOR],
      ["msg", "peek"],
      ["msg", "peek", ID],
      ["msg", "transfer", ID, "--to", "message:x", "--evidence", "e"],
      ["msg", "show"],
      ["msg", "close", ID, "--acceptance", ID],
      ["msg", "close", ID, "--continue", "message:x", "--evidence", "e", "--work", "x"],
      ["msg", "close", ID, "--continue", "message:x"],
      ["msg", "close", ID, "--continue", "thread:x", "--evidence", "e"],
      ["msg", "send", "--to", TECH_ROLE, "--body", "x", "--link", "work=ck-0001"],
      ["msg", "get", ID],
      ["msg", "show", ID, "--role", TECH_ROLE],
      ["msg", "show", "--worker", "fixture"],
      ["msg", "history", "--since", "yesterday"],
      ["msg", "history", "--limit", "0"],
      ["msg", "inbox", "extra"],
      ["msg", "show", "--include-body"],
      ["decision", "list"],
      ["store", "rebuild", "--role", TECH_ROLE],
      ["store", "rebuild", "--native-id", COORDINATOR],
      ["store", "history", "prune"],
      ["store", "prune", "--native-id", COORDINATOR],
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
      "msg close ID [--work [APP:]WORK_ID] [--superseded-by ID] [--question SAFE_ID]",
    );
    for (const retired of ["msg done", "msg status", "msg retain", "msg decide", "--role"]) {
      expect(help.out).not.toContain(retired);
    }
    expect(help.out).toContain("msg show ID");
    expect(help.out).toContain("msg close ID --continue work:[APP:]WORK_ID|question:ID|message:ID");
    expect(help.out).not.toContain("msg peek");
    expect(help.out).not.toContain("msg transfer");
    expect((await command("msg", "send", "--help")).out).toContain(
      "msg send --to ADDRESS [--default-role] [--from ADDRESS] [--key KEY] --body-file FILE " +
        "[--link KIND:ID ...]",
    );
    expect(help.out).toContain("msg inbox [--all] [--peek]");
    expect(help.out).toContain("msg history [ADDRESS]");
    const store = await command("store", "--help");
    expect(store.out).toContain("store rebuild");
    expect(store.out).toContain("store prune");
    expect(store.out).not.toContain("store import");
  });
});
