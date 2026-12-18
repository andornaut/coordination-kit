import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { TEST_CONTEXT } from "../../src/core/testFixtures.ts";
import { Store, storePath } from "../../src/store/db.ts";
import { listQuestions } from "../../src/store/decisions/questions.ts";
import { canonicalJson, eventHash } from "../../src/store/eventCodec.ts";
import { codexReceiptDirectory } from "../../src/store/messages/codexReceipts.ts";
import { peekInbox } from "../../src/store/messages/messages.ts";
import { COORDINATOR, GAME, storeFixture, TECH } from "../../src/store/testStore.ts";
import { GENESIS, type JsonObject, type StoredEvent } from "../../src/store/types.ts";
import { migrate } from "./coordination-kit-21.ts";

const TECH_ROLE = `${GAME}/tech`;
const SENDER = { nativeId: COORDINATOR, role: "game-coordinator" };
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** A Coordination Kit 20 journal holding `drafts`, chained from seq 1. */
function journal(drafts: readonly [string, string, JsonObject][]): StoredEvent[] {
  const events: StoredEvent[] = [];
  for (const [kind, key, payload] of drafts) {
    const previous = events.at(-1);
    const draft = {
      actor: SENDER,
      at: `2026-12-01T00:00:${String(events.length).padStart(2, "0")}.000Z`,
      key,
      kind,
      payload,
      prevHash: previous?.hash ?? GENESIS,
      seq: events.length + 1,
    };
    events.push({ ...draft, hash: eventHash(draft) });
  }
  return events;
}

function sent(n: number): [string, string, JsonObject] {
  return [
    "msg.sent",
    `msg.sent:${id(n)}`,
    { body: `Message ${n}.`, from: SENDER.role, id: id(n), links: [], to: TECH_ROLE },
  ];
}

function setup(drafts: readonly [string, string, JsonObject][]) {
  const { layout } = storeFixture();
  const batches = join(storePath(layout), "journal", "batches");
  mkdirSync(batches, { recursive: true });
  writeFileSync(
    join(batches, "0000000000000001.json"),
    `${canonicalJson({ events: journal(drafts), schema: 2 })}\n`,
  );
  writeFileSync(join(layout.varDir, "coordination-authority.json"), "{}\n");
  return layout;
}

const SHA = "0123456789abcdef0123456789abcdef01234567";

it("rewrites open records into a fresh journal and fixes the skill layout", () => {
  const finished = { id: "adw-0002", repository: GAME };
  const layout = setup([
    sent(1),
    sent(2),
    ["inbox.read", "inbox.read:1", { delivered: [id(1), id(2)], role: TECH_ROLE }],
    ["msg.closed", `msg.closed:${id(1)}`, { id: id(1), state: "handled" }],
    ["wake.claimed", `wake.claimed:${id(9)}`, { role: TECH_ROLE, wake: id(9) }],
    [
      "question.opened",
      "question.opened:q-1",
      {
        codex: { attempt: 1, dependsOn: [{ id: "adw-0001", repository: GAME }], thread: TECH },
        id: "q-1",
        options: [],
        role: TECH_ROLE,
        title: "Which palette?",
      },
    ],
    ["work.evidence", "work.evidence:1", { ...finished, sha: SHA, stage: "verified" }],
    ["work.finished", `work.finished:${GAME}:adw-0002`, { ...finished, owner: TECH_ROLE }],
  ]);
  const root = (...path: string[]) => join(layout.root, ...path);
  const app = (...path: string[]) => join(layout.root, layout.config.apps[GAME]!.path, ...path);
  const skill = (path: string) => {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "SKILL.md"), "# Skill\n");
  };
  // The root: a real `.claude/skills` with a kit copy, a project skill, a duplicate of a shared
  // skill and a link into the shared folder; Codex copies, links and a project skill.
  for (const name of ["coordination-session", "own-skill", "dup-skill"]) {
    skill(root(".claude/skills", name));
  }
  symlinkSync("../../.agents/skills/own-shared", root(".claude/skills/shared-link"));
  for (const name of ["coordination-session", "coordination-status", "own-shared", "dup-skill"]) {
    skill(root(".agents/skills", name));
  }
  skill(root(".codex/skills/coordination-status"));
  skill(root(".codex/skills/codex-only"));
  symlinkSync(
    root(".agents/skills/coordination-session"),
    root(".codex/skills/coordination-session"),
  );
  symlinkSync("../../.claude/skills/own-skill", root(".codex/skills/own-skill"));
  // The app: `.claude/skills` already links to the shared folder; Codex holds a project skill and
  // a link elsewhere, which stays.
  skill(app(".agents/skills/coordination-work-review"));
  mkdirSync(app(".claude"));
  symlinkSync("../.agents/skills", app(".claude/skills"));
  skill(app(".codex/skills/codex-only"));
  symlinkSync(root("docs"), app(".codex/skills/elsewhere"));
  for (const folder of [root(".agents/skills"), root(".claude/skills"), app(".agents/skills")]) {
    writeFileSync(join(folder, ".coordination-kit.json"), "{}\n");
  }
  expect(() => Store.forLayout(TEST_CONTEXT, layout)).toThrow("store-migration-required");
  mkdirSync(codexReceiptDirectory(layout), { recursive: true });
  for (const name of [`${id(9)}.json`, `${id(9)}.json.lock`, "notes.txt"]) {
    writeFileSync(join(codexReceiptDirectory(layout), name), "{}\n");
  }

  const moved = (from: string, to: string) => ({ from, to });
  expect(migrate(layout.root)).toEqual({
    events: { after: 4, before: 8 },
    migrated: true,
    registry: [],
    schema: 1,
    skills: {
      kept: [app(".codex/skills/elsewhere")],
      linked: [root(".claude/skills")],
      moved: [
        moved(root(".claude/skills/own-skill"), root(".agents/skills/own-skill")),
        moved(root(".codex/skills/codex-only"), root(".agents/skills/codex-only")),
        moved(app(".codex/skills/codex-only"), app(".agents/skills/codex-only")),
      ],
      removed: [
        root(".agents/skills/.coordination-kit.json"),
        root(".agents/skills/coordination-status"),
        root(".claude/skills/.coordination-kit.json"),
        root(".claude/skills/coordination-session"),
        root(".claude/skills/dup-skill"),
        root(".claude/skills/shared-link"),
        root(".claude/skills"),
        root(".codex/skills/coordination-session"),
        root(".codex/skills/coordination-status"),
        root(".codex/skills/own-skill"),
        root(".codex/skills"),
        root(".codex"),
        app(".agents/skills/.coordination-kit.json"),
        app(".agents/skills/coordination-work-review"),
      ],
    },
    wakeReceipts: 2,
  });
  expect(readdirSync(codexReceiptDirectory(layout))).toEqual(["notes.txt"]);
  expect(readdirSync(root(".claude/skills")).sort()).toEqual([
    "codex-only",
    "coordination-session",
    "dup-skill",
    "own-shared",
    "own-skill",
  ]);
  expect(readdirSync(app(".claude/skills")).sort()).toEqual(["codex-only"]);
  expect(readdirSync(app(".codex/skills"))).toEqual(["elsewhere"]);
  expect(existsSync(join(layout.varDir, "coordination-authority.json"))).toBe(false);
  const store = Store.forLayout(TEST_CONTEXT, layout);
  try {
    expect(store.events().map(({ kind }) => kind)).toEqual([
      "msg.sent",
      "msg.collected",
      "question.opened",
      "work.finished",
    ]);
    expect(store.events().at(-1)!.payload).toEqual({ ...finished, owner: TECH_ROLE, sha: SHA });
    expect(peekInbox(store, TECH_ROLE).messages).toMatchObject([
      { body: "Message 2.", id: id(2), state: "delivered" },
    ]);
    expect(listQuestions(store)).toMatchObject([
      { codex: { thread: TECH }, dependsOn: [{ id: "adw-0001", repository: GAME }], id: "q-1" },
    ]);
  } finally {
    store.close();
  }
  expect(migrate(layout.root)).toMatchObject({
    migrated: false,
    skills: { kept: [app(".codex/skills/elsewhere")], linked: [], moved: [], removed: [] },
  });
});

it("refuses an open store-only proposal, an active policy hold and an unknown kind", () => {
  const layout = setup([
    ["project-task.proposed", "project-task.proposed:p-1", { id: "p-1" }],
    ["project-task.proposed", "project-task.proposed:adw-0001", { app: GAME, id: "adw-0001" }],
    ["hold.policy-set", "hold.policy-set:h-1", { id: "h-1", scope: "role" }],
    ["hold.imported", "hold.imported:h-2", { id: "h-2", state: "preserved" }],
    ["hold.released", "hold.released:h-2", { id: "h-2" }],
    ["mystery.kind", "mystery.kind:1", {}],
  ]);
  // A project skill that differs from the shared one of the same name.
  for (const [folder, text] of [
    [".claude/skills", "# Mine\n"],
    [".agents/skills", "# Shared\n"],
  ] as const) {
    mkdirSync(join(layout.root, folder, "clash"), { recursive: true });
    writeFileSync(join(layout.root, folder, "clash", "SKILL.md"), text);
  }
  const work = join(layout.root, layout.config.apps[GAME]!.path, "docs", "work");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "adw-0001.md"), "---\nid: adw-0001\n---\n");
  const before = readFileSync(
    join(storePath(layout), "journal", "batches", "0000000000000001.json"),
  );
  expect(() => migrate(layout.root)).toThrow(
    `${join(layout.root, ".claude/skills/clash")} differs from ` +
      `${join(layout.root, ".agents/skills/clash")}; open store-only proposal p-1; ` +
      "active imported or policy hold h-1; " +
      "unknown event kind mystery.kind at seq 6",
  );
  expect(
    readFileSync(join(storePath(layout), "journal", "batches", "0000000000000001.json")),
  ).toEqual(before);
  expect(existsSync(join(layout.varDir, "coordination-authority.json"))).toBe(true);
  expect(readdirSync(join(layout.root, ".claude/skills"))).toEqual(["clash"]);
});
