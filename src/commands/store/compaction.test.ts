import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";

import { expect, it, vi } from "vitest";

import { main } from "../../cli.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE } from "../../core/cli/io.ts";
import { gameLayout } from "../../core/configuration/layout.ts";
import { systemGit } from "../../core/git.ts";
import { TEST_CLOCK, TEST_CONTEXT } from "../../core/testFixtures.ts";
import { readRegistry, updateRegistry } from "../../registry/store.ts";
import { showBrief, storeReview } from "../../review/storeBrief.ts";
import { legacyStorePath, Store } from "../../store/db.ts";
import { canonicalJson, sha256 } from "../../store/eventCodec.ts";
import { fileAuthority } from "../../store/files/authority.ts";
import { fileCheckpointQualifier } from "../../store/files/compaction/generation.ts";
import {
  fileCheckpointJournal,
  readFileCheckpointSource,
} from "../../store/files/compaction/generationSource.ts";
import {
  fenceFileJournal,
  openFileJournal,
  readFileJournalReservation,
  reserveFileJournalHead,
  retiredFileJournalSnapshot,
} from "../../store/files/journal.ts";
import {
  closeMessage,
  messageStatus,
  readInbox,
  retainMessage,
  sendMessage,
} from "../../store/messages/messages.ts";
import { recordSession } from "../../store/sessions/handoffs.ts";
import { COORDINATOR, GAME, storeFixture, TECH } from "../../store/testStore.ts";
import { closeRequest, importRequest } from "../../store/work-records/requests.ts";

// These command cases exercise real registry and journal lock processes.
vi.setConfig({ testTimeout: 15_000 });

const OWNER = { nativeId: TECH, role: "archies-dog-walks/tech" };
const SENDER = { nativeId: COORDINATOR, role: "game-coordinator" };
const BODY = "Historical test original";
const REPLACEMENT = "work/fixture#verified-original";
const ID = "00000000-0000-4000-8000-000000000001";
const OTHER_ID = "00000000-0000-4000-8000-000000000002";
const OUTSIDE_ID = "00000000-0000-4000-8000-000000000003";

function recentId(index: number): string {
  return `00000000-0000-4000-8001-${String(index).padStart(12, "0")}`;
}

function fixture(
  hasReplacement = true,
  early?: (store: Store) => void,
  recentCount = 100,
  initialClose: "current" | "legacy-uncollected" = "current",
) {
  const { base, layout, root } = storeFixture();
  execFileSync("git", ["-C", root, "init", "-q", "--initial-branch=main"]);
  writeFileSync(join(root, ".gitignore"), "/.coordination-kit/\n");
  const outside = join(base, "prior-state");
  writeFileSync(
    join(layout.varDir, "work-protocol.json"),
    JSON.stringify({ schema: 2, stateRoot: outside }),
  );
  const store = Store.forLayout(TEST_CONTEXT, layout);
  const closeInitial = (id: string, evidence: readonly string[]) => {
    if (initialClose === "legacy-uncollected") {
      store.append({
        actor: OWNER,
        key: `msg.closed:${id}`,
        kind: "msg.closed",
        payload: { evidence, id, state: "handled", supersededBy: null, work: null },
      });
    } else {
      closeMessage(store, OWNER, id, { evidence });
    }
  };
  const start = (key: string) =>
    store.append({
      actor: OWNER,
      key: `session.started:${key}`,
      kind: "session.started",
      payload: { ...OWNER, cwd: "/fixture", harness: "claude", version: "3.4.4" },
    }).event;
  start("anchor");
  const routine = start("historical");
  sendMessage(store, SENDER, { body: BODY, id: ID, intent: "queue", to: OWNER.role });
  closeInitial(ID, hasReplacement ? [REPLACEMENT] : []);
  const closeSeq = store.head().seq;
  if (!hasReplacement) {
    sendMessage(store, SENDER, { body: BODY, id: OUTSIDE_ID, intent: "queue", to: OWNER.role });
    closeInitial(OUTSIDE_ID, []);
  }
  early?.(store);
  store.transaction(() => {
    for (let index = 0; index < recentCount; index++) {
      start(`recent-${index}`);
      const id = recentId(index);
      sendMessage(store, SENDER, { body: "Recent original", id, intent: "queue", to: OWNER.role });
      closeMessage(store, OWNER, id, { evidence: [REPLACEMENT] });
    }
  });
  const head = store.head();
  store.close();
  const target = join(layout.varDir, "coordination");
  const restore = join(base, "restored-journal");
  cpSync(target, restore, { recursive: true });
  const evidence = join(base, "evidence.json");
  const receipt = join(base, "receipt.json");
  const selectors = {
    head,
    messages: [{ closeSeq, id: ID, owner: OWNER.role, replacement: REPLACEMENT }],
    registryRevision: 1,
    routineEventSequences: [routine.seq],
    schema: 1,
  };
  const writeEvidence = (value: unknown = selectors) => {
    writeFileSync(evidence, JSON.stringify(value));
  };
  writeEvidence();
  const common = ["--restore", restore, "--evidence", evidence, "--receipt", receipt];
  const run = async (args: string[], nativeId = COORDINATOR) => {
    let out = "";
    let err = "";
    const code = await main(
      {
        cwd: base,
        env: { CLAUDE_CODE_SESSION_ID: nativeId },
        err: (text) => (err += text),
        out: (text) => (out += text),
      },
      ["--root", root, "store", ...args],
    );
    return { code, err, out };
  };
  return {
    base,
    common,
    head,
    layout,
    receipt,
    restore,
    run,
    selectors,
    target,
    writeEvidence,
  };
}

type Fixture = ReturnType<typeof fixture>;

/** The checkpoint activation builds at the live head, for simulating an interrupted fence. */
function liveSelection(
  { layout, selectors: evidence, target }: Pick<Fixture, "layout" | "selectors" | "target">,
  id: string,
  policy?: { evidence: Record<string, unknown>; selected: readonly string[]; window: number },
) {
  const authority = fileAuthority(systemGit(process.env), layout, legacyStorePath(layout))!;
  const scope = {
    registeredGames: new Set(Object.keys(layout.config.apps)),
    registeredRoles: new Set(Object.keys(readRegistry(layout).roles)),
    registryRevision: 1,
    ...(policy === undefined
      ? {}
      : {
          messageWindow: policy.window,
          policyEvidenceDigest: sha256(canonicalJson(policy.evidence)),
        }),
    verifiedEvidence: {
      head: evidence.head,
      messageIds: new Set(policy?.selected ?? evidence.messages.map((message) => message.id)),
      registryRevision: 1,
      routineEventSequences: new Set(policy === undefined ? evidence.routineEventSequences : []),
    },
  };
  const qualify = fileCheckpointQualifier(() => scope, authority.receipt.head);
  const { receipt } = qualify(readFileCheckpointSource(target));
  return { ...receipt, id };
}

/** Every regular file under the store by content digest, and its reservation. */
function storeState(target: string) {
  return {
    files: Object.fromEntries(
      readdirSync(target, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => {
          const file = join(entry.parentPath, entry.name);
          const digest = createHash("sha256").update(readFileSync(file)).digest("hex");
          return [relative(target, file), digest] as const;
        })
        .sort(([left], [right]) => left.localeCompare(right)),
    ),
    reservation: readFileJournalReservation(target),
  };
}

function write(layout: Fixture["layout"], change: (store: Store) => void): void {
  const store = Store.forLayout(TEST_CONTEXT, layout);
  try {
    store.transaction(() => change(store));
  } finally {
    store.close();
  }
}

function activation(id: string, args: readonly string[], ...mode: string[]): string[] {
  return ["compaction", "activate", ...mode, "--approval", "decision-1", id, ...args];
}

function closedHistory(
  { base, head, selectors, target }: Fixture,
  selection: "standard" | "worker-target" | "complete-token" | "historical-request" = "standard",
) {
  const original = openFileJournal(target).snapshot();
  const cohortPath = join(base, "cohort.json");
  const legacy = selection !== "standard";
  const ids =
    selection === "standard"
      ? [ID]
      : selection === "worker-target"
        ? [LEGACY_WORKER_ID]
        : selection === "historical-request"
          ? [LEGACY_COMPLETE_ID]
          : [LEGACY_COMPLETE_ID, LEGACY_OVERLAP_ID];
  const originals = ids.map((id) => {
    const event = original.events.find(
      ({ kind, payload }) => kind === (legacy ? "msg.imported" : "msg.sent") && payload.id === id,
    )!;
    return {
      id,
      owner: OWNER.role,
      originalSeq: event.seq,
      closeSeq: legacy ? event.seq : selectors.messages[0]!.closeSeq,
      disposition: legacy ? "superseded" : "handled",
      bodySha256: event.payload.bodySha256,
      ...(id === LEGACY_WORKER_ID || id === LEGACY_OVERLAP_ID
        ? { legacyWorkerTarget: WORKER_TARGET }
        : {}),
      ...(selection === "complete-token" || selection === "historical-request"
        ? { legacyCompleteToken: true }
        : {}),
      ...(selection === "historical-request"
        ? {
            closedRequestReferences: original.events
              .filter(
                ({ kind, payload }) =>
                  kind.startsWith("request.") && payload.id === HISTORICAL_REQUEST,
              )
              .map(({ seq }) => ({ request: HISTORICAL_REQUEST, seq })),
          }
        : {}),
    };
  });
  const cohort = JSON.stringify({
    schema: 1,
    state: "requested-cohort-not-activation-evidence",
    head,
    registryRevision: 1,
    window: 100,
    count: originals.length,
    originals,
  });
  writeFileSync(cohortPath, cohort);
  const approval = ["--closed-history", "decision-closed-history"];
  const mode = [...approval, "--cohort", cohortPath, "--cohort-sha256", sha256(cohort)];
  return { approval, cohort, cohortPath, mode, original };
}

async function planClosedHistory(current: Fixture, mode: readonly string[]) {
  const preview = await current.run(["compaction", "plan", ...mode, "--restore", current.restore]);
  expect(preview.code, preview.err).toBe(EXIT_OK);
  return JSON.parse(preview.out) as {
    cohortSha256: string;
    evidence: { baseHead: unknown; cohortSha256: string; schema: number; selected: string[] };
    excluded: unknown[];
    replay: unknown;
    selected: string[];
  };
}

const LEGACY_ID = "00000000-0000-4000-8002-000000000001";
const LEGACY_WORKER_ID = "00000000-0000-4000-8002-000000000006";
const WORKER_TARGET = "00000000-0000-4000-8002-000000000007";
const LEGACY_COMPLETE_ID = "00000000-0000-4000-8002-000000000008";
const LEGACY_OVERLAP_ID = "00000000-0000-4000-8002-000000000009";
const LEGACY_COMPLETE_BODY = "The historical note says Complete.";
const HISTORICAL_REQUEST = "legacy-intake";
const PROSPECTIVE_REQUEST = "exact-source-intake";
const OPEN_ID = "00000000-0000-4000-8002-000000000002";
const RETAINED_ID = "00000000-0000-4000-8002-000000000003";
const REFERENCED_ID = "00000000-0000-4000-8002-000000000004";
const LINKER_ID = "00000000-0000-4000-8002-000000000005";
const POLICY_ID = "standing-history";
const POLICY = ["--policy", POLICY_ID];
const POLICY_TERMS = {
  approval: "user-standing-decision",
  minAgeDays: 0,
  role: OWNER.role,
  window: 100,
};
const CONFIG_SHA256 = /^[0-9a-f]{64}$/u;

function importTerminalMessage(
  store: Store,
  id: string,
  { complete = false, workerTarget }: { complete?: boolean; workerTarget?: string } = {},
): void {
  const body = complete ? LEGACY_COMPLETE_BODY : BODY;
  store.append({
    actor: { nativeId: null, role: null },
    key: `msg.imported:${id}`,
    kind: "msg.imported",
    payload: {
      body,
      bodySha256: sha256(body),
      closedAt: TEST_CLOCK().toISOString(),
      createdAt: TEST_CLOCK().toISOString(),
      deliveredAt: TEST_CLOCK().toISOString(),
      evidence: [],
      from: SENDER.role,
      id,
      intent: "queue",
      legacy: { source: "fixture" },
      links: workerTarget === undefined ? [] : [{ kind: "worker-target", ref: workerTarget }],
      retention: null,
      state: complete || workerTarget !== undefined ? "superseded" : "handled",
      supersededBy: null,
      to: OWNER.role,
      unconfirmed: false,
      work: null,
    },
  });
}

/** Aged originals a policy must protect, and a closed legacy import with no `msg.closed`. */
function protectedHistory(store: Store): void {
  importTerminalMessage(store, LEGACY_ID);
  importTerminalMessage(store, LEGACY_WORKER_ID, { workerTarget: WORKER_TARGET });
  importTerminalMessage(store, LEGACY_COMPLETE_ID, { complete: true });
  importTerminalMessage(store, LEGACY_OVERLAP_ID, { complete: true, workerTarget: WORKER_TARGET });
  const send = (id: string, links: { kind: string; ref: string }[] = []) =>
    sendMessage(store, SENDER, { body: BODY, id, intent: "queue", links, to: OWNER.role });
  send(OPEN_ID);
  send(RETAINED_ID);
  retainMessage(store, OWNER, RETAINED_ID, {
    nextBoundary: "next review",
    owner: OWNER.role,
    reason: "still needed",
  });
  send(REFERENCED_ID);
  closeMessage(store, OWNER, REFERENCED_ID, { evidence: [] });
  send(LINKER_ID, [{ kind: "message", ref: REFERENCED_ID }]);
}

function request(
  store: Store,
  id: string,
  reference: string,
  question: string | null = null,
): void {
  importRequest(store, SENDER, {
    id,
    kind: "request",
    owner: OWNER.role,
    question,
    reason: null,
    requiredOwner: null,
    source: { origin: "relay", reference },
    state: "open",
    summary: "Take a look",
    updatedAt: TEST_CLOCK().toISOString(),
    work: [],
  });
}

function historicalRequestHistory(store: Store): void {
  protectedHistory(store);
  request(
    store,
    HISTORICAL_REQUEST,
    `message:${JSON.stringify([LEGACY_COMPLETE_ID, SENDER.role, OWNER.role])}`,
  );
  closeRequest(store, OWNER, {
    id: HISTORICAL_REQUEST,
    reason: `Historical evidence (message:${LEGACY_COMPLETE_ID})`,
  });
}

function configurePolicies(current: Fixture, compactionPolicies: Record<string, unknown>) {
  const path = current.layout.configFile;
  const config = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...config, compactionPolicies }));
}

function policyRestore(current: Fixture, terms = POLICY_TERMS) {
  configurePolicies(current, { [POLICY_ID]: terms });
  const { base, target } = current;
  const restore = join(base, "policy-restore");
  cpSync(target, restore, { recursive: true });
  const common = current.common.map((value) => (value === current.restore ? restore : value));
  return { common, restore };
}

async function planPolicy(current: Fixture, restore: string) {
  const preview = await current.run(["compaction", "plan", ...POLICY, "--restore", restore]);
  expect(preview.code, preview.err).toBe(EXIT_OK);
  return JSON.parse(preview.out) as {
    cohort: { count: number; sha256: string };
    evidence: Record<string, unknown>;
    excluded: { id: string; reason: string }[];
    head: Fixture["head"];
    policy: Record<string, unknown>;
    registryRevision: number;
    replay: unknown;
    selected: string[];
    window: number;
  };
}

/** A legacy or replayed writer reopens a closed original by retaining it. */
function retainClosed(store: Store): void {
  store.append({
    actor: OWNER,
    key: `msg.retained:${ID}:late`,
    kind: "msg.retained",
    payload: { id: ID, nextBoundary: "next review", owner: OWNER.role, reason: "still needed" },
  });
}

it("replays a closed-history batch on an independent restore and activates it after later writes", async () => {
  const current = fixture(false);
  const { common, head, layout, restore, run, target, writeEvidence } = current;
  const { approval, cohort, cohortPath, mode, original } = closedHistory(current);
  expect(await run(["compaction", "prepare", ...common])).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: compaction-message-replacement-unverified\n",
  });
  expect(await run(["compaction", "plan", ...approval, "--restore", restore])).toMatchObject({
    code: EXIT_USAGE,
  });
  const plan = await planClosedHistory(current, mode);
  expect(plan.cohortSha256).toBe(sha256(cohort));
  expect(plan.evidence).toMatchObject({ baseHead: head, cohortSha256: plan.cohortSha256 });
  expect(plan.evidence).toMatchObject({ schema: 3, selected: [ID] });
  expect(plan.evidence).not.toHaveProperty("checkpointDigest");
  expect(plan.selected).toEqual([ID]);
  expect(plan.excluded).toEqual([]);
  expect(plan.replay).toMatchObject({ stateEquivalent: true, removedBodies: 1 });
  expect(openFileJournal(target).snapshot()).toEqual(original);
  writeEvidence(plan.evidence);
  const prepare = ["compaction", "prepare", ...mode, ...common];
  expect(await run([...prepare, OTHER_ID])).toMatchObject({ code: EXIT_USAGE });
  writeEvidence({ ...plan.evidence, selected: [recentId(0)] });
  expect(await run(prepare)).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: closed-history-evidence-mismatch\n",
  });
  writeEvidence(plan.evidence);
  const reformatted = `${cohort}\n`;
  writeFileSync(cohortPath, reformatted);
  const changedCohort = prepare.map((argument) =>
    argument === sha256(cohort) ? sha256(reformatted) : argument,
  );
  expect(await run(changedCohort)).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: closed-history-evidence-mismatch\n",
  });
  writeFileSync(cohortPath, cohort);
  const prepared = await run(prepare);
  expect(prepared.code, prepared.err).toBe(EXIT_OK);
  expect(readFileJournalReservation(target)).toBeUndefined();
  expect(openFileJournal(target).snapshot()).toEqual(original);
  const { id } = JSON.parse(prepared.out) as { id: string };

  write(layout, (store) => {
    recordSession(store, OWNER, {
      cwd: "/fixture",
      harness: "claude",
      key: "after-prepare",
      version: "10.0.0",
    });
    sendMessage(store, SENDER, {
      body: "Later original",
      id: recentId(400),
      intent: "queue",
      to: OWNER.role,
    });
  });
  const live = openFileJournal(target).events().at(-1)!;
  const activated = await run(activation(id, common, ...mode));
  expect(activated.code, activated.err).toBe(EXIT_OK);
  const output = JSON.parse(activated.out) as {
    baseHead: unknown;
    checkpoint: { head: unknown };
  };
  expect(output.baseHead).toEqual(head);
  expect(output.checkpoint.head).toEqual({ hash: live.hash, seq: live.seq });
  const selected = readFileCheckpointSource(target);
  expect(selected.previous?.selection.head).toEqual(output.checkpoint.head);
  const body = (id: string) =>
    selected.events.find(({ kind, payload }) => kind === "msg.sent" && payload.id === id)?.payload
      .body;
  expect(body(ID)).toBeUndefined();
  expect(body(OUTSIDE_ID)).toBe(BODY);
  expect(body(recentId(400))).toBe("Later original");
});

it("refuses a closed-history activation after a later write retains a selected original", async () => {
  const current = fixture(false);
  const { common, layout, run, target, writeEvidence } = current;
  const { mode } = closedHistory(current);
  writeEvidence((await planClosedHistory(current, mode)).evidence);
  const prepared = await run(["compaction", "prepare", ...mode, ...common]);
  expect(prepared.code, prepared.err).toBe(EXIT_OK);
  const { id } = JSON.parse(prepared.out) as { id: string };
  write(layout, retainClosed);
  const before = storeState(target);
  expect(await run(activation(id, common, ...mode))).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: compaction-selection-changed\n",
  });
  expect(storeState(target)).toEqual(before);
});

it.each([
  { selection: "worker-target", ids: [LEGACY_WORKER_ID], expectedBody: BODY },
  {
    selection: "complete-token",
    ids: [LEGACY_COMPLETE_ID, LEGACY_OVERLAP_ID],
    expectedBody: LEGACY_COMPLETE_BODY,
  },
  {
    selection: "historical-request",
    ids: [LEGACY_COMPLETE_ID],
    expectedBody: LEGACY_COMPLETE_BODY,
  },
] as const)(
  "activates a digest-bound legacy $selection cohort without changing its event envelopes",
  async ({ expectedBody, ids, selection }) => {
    const current = fixture(
      false,
      selection === "historical-request" ? historicalRequestHistory : protectedHistory,
    );
    const { common, layout, run, target, writeEvidence } = current;
    const { mode, original } = closedHistory(current, selection);
    const plan = await planClosedHistory(current, mode);
    expect(plan.selected).toEqual(ids);
    expect(plan.excluded).toEqual([]);
    expect(plan.replay).toMatchObject({ removedBodies: ids.length, stateEquivalent: true });
    writeEvidence(plan.evidence);
    const prepared = await run(["compaction", "prepare", ...mode, ...common]);
    expect(prepared.code, prepared.err).toBe(EXIT_OK);
    expect(openFileJournal(target).snapshot()).toEqual(original);
    const { id } = JSON.parse(prepared.out) as { id: string };

    write(layout, (store) => {
      sendMessage(store, SENDER, {
        body: "Later original",
        id: recentId(400),
        intent: "queue",
        to: OWNER.role,
      });
    });
    const activated = await run(activation(id, common, ...mode));
    expect(activated.code, activated.err).toBe(EXIT_OK);
    const selected = readFileCheckpointSource(target);
    for (const selectedId of ids) {
      const originalEvent = original.events.find(({ payload }) => payload.id === selectedId)!;
      const { body, ...payload } = originalEvent.payload;
      expect(body).toBe(expectedBody);
      expect(selected.events[originalEvent.seq - 1]).toEqual({ ...originalEvent, payload });
    }
    expect(selected.events.at(-1)?.payload.body).toBe("Later original");
    expect(selected.events.find((event) => event.payload.id === LEGACY_ID)?.payload.body).toBe(
      BODY,
    );
  },
);

it("refuses an exact legacy cohort if the recipient records a later close before activation", async () => {
  const current = fixture(false, protectedHistory);
  const { common, layout, run, target, writeEvidence } = current;
  const { mode } = closedHistory(current, "worker-target");
  writeEvidence((await planClosedHistory(current, mode)).evidence);
  const prepared = await run(["compaction", "prepare", ...mode, ...common]);
  expect(prepared.code, prepared.err).toBe(EXIT_OK);
  const { id } = JSON.parse(prepared.out) as { id: string };
  write(layout, (store) => {
    store.append({
      actor: OWNER,
      key: `msg.closed:${LEGACY_WORKER_ID}`,
      kind: "msg.closed",
      payload: { id: LEGACY_WORKER_ID, state: "handled" },
    });
  });
  const before = storeState(target);
  expect(await run(activation(id, common, ...mode))).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: compaction-selection-changed\n",
  });
  expect(storeState(target)).toEqual(before);
});

it("refuses a legacy COMPLETE token cohort after the bus records a selected message as canonical", async () => {
  const current = fixture(false, protectedHistory);
  const { common, layout, run, target, writeEvidence } = current;
  const { mode } = closedHistory(current, "complete-token");
  writeEvidence((await planClosedHistory(current, mode)).evidence);
  const prepared = await run(["compaction", "prepare", ...mode, ...common]);
  expect(prepared.code, prepared.err).toBe(EXIT_OK);
  const { id } = JSON.parse(prepared.out) as { id: string };
  write(layout, (store) => {
    store.append({
      actor: { nativeId: null, role: "delivery-kit" },
      key: "bus.complete:test-late-legacy",
      kind: "bus.complete",
      payload: {
        game: GAME,
        messageId: LEGACY_OVERLAP_ID,
        sha: "a".repeat(40),
        source: "legacy-message",
        work: [],
      },
    });
  });
  const before = storeState(target);
  expect(await run(activation(id, common, ...mode))).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: compaction-selection-changed\n",
  });
  expect(storeState(target)).toEqual(before);
});

it("preserves an additional request reference written after preparing historical cleanup", async () => {
  const current = fixture(false, historicalRequestHistory);
  const { common, layout, run, target, writeEvidence } = current;
  const { mode } = closedHistory(current, "historical-request");
  writeEvidence((await planClosedHistory(current, mode)).evidence);
  const prepared = await run(["compaction", "prepare", ...mode, ...common]);
  expect(prepared.code, prepared.err).toBe(EXIT_OK);
  const { id } = JSON.parse(prepared.out) as { id: string };
  write(layout, (store) => {
    request(store, "late-open-request", `message:${LEGACY_COMPLETE_ID}`);
  });
  const before = storeState(target);
  expect(await run(activation(id, common, ...mode))).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: compaction-selection-changed\n",
  });
  expect(storeState(target)).toEqual(before);
});

it("requires exact qualification, preserves original loose records and resumes the same fenced ID", async () => {
  const current = fixture();
  const { base, common, head, layout, receipt, restore, run, selectors, target, writeEvidence } =
    current;
  const oldBatch = join(target, "journal", "batches", "0000000000000001.json");
  const oldBytes = readFileSync(oldBatch);
  const original = readdirSync(target, { recursive: true }).sort();

  const result = await run(["compaction", "prepare", ...common], "");
  expect(result).toMatchObject({ code: EXIT_OK, err: "" });
  const bytes = readFileSync(receipt, "utf8");
  expect(result.out.length).toBeLessThan(1024);
  expect(JSON.parse(result.out)).toEqual(JSON.parse(bytes));
  expect(JSON.parse(bytes)).toMatchObject({ baseHead: head, registryRevision: 1, schema: 2 });
  expect(Object.keys(JSON.parse(bytes) as object).sort()).toEqual([
    "baseHead",
    "cutoverId",
    "evidenceDigest",
    "id",
    "registryRevision",
    "restoreDigest",
    "restored",
    "schema",
    "selectionDigest",
  ]);
  expect(bytes).not.toContain(BODY);
  expect(bytes).not.toContain("entries");
  expect(readdirSync(target, { recursive: true }).sort()).toEqual(original);
  expect(await run(["compaction", "prepare", ...common])).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: compaction-receipt-exists\n",
  });
  expect(readFileSync(receipt, "utf8")).toBe(bytes);
  const { id } = JSON.parse(bytes) as { id: string };
  expect(await run(["compaction", "activate", id, ...common])).toMatchObject({
    code: EXIT_USAGE,
  });
  expect(await run(activation(OTHER_ID, common))).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: compaction-receipt-mismatch\n",
  });

  const activate = activation(id, common);
  writeEvidence({ ...selectors, routineEventSequences: [] });
  expect(await run(activate)).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: compaction-receipt-mismatch\n",
  });
  writeEvidence();
  const otherRestore = join(base, "alternate-restore");
  cpSync(restore, otherRestore, { recursive: true });
  expect(await run(activate.map((arg) => (arg === restore ? otherRestore : arg)))).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: compaction-receipt-mismatch\n",
  });

  expect(() =>
    fenceFileJournal(
      target,
      liveSelection(current, id),
      () => {},
      () => {
        throw new Error("interrupted");
      },
    ),
  ).toThrow("interrupted");
  expect(() => Store.readLayout(TEST_CONTEXT, layout)).toThrow("checkpoint-selection-pending");
  const resumed = await run(activate);
  expect(resumed).toMatchObject({ code: EXIT_OK, err: "" });
  expect(JSON.parse(resumed.out)).toMatchObject({
    approval: "decision-1",
    checkpoint: { head },
    id,
  });
  expect(await run(activate)).toEqual(resumed);
  expect(readFileSync(oldBatch)).toEqual(oldBytes);
  expect(openFileJournal(restore).snapshot().events.at(-1)).toMatchObject(head);
  const store = Store.readLayout(TEST_CONTEXT, layout)!;
  try {
    expect(store.verify().head).toEqual(head);
    expect(messageStatus(store, ID, true)).toMatchObject({ bodyExpired: true, state: "handled" });
    expect(
      store.events().find(({ seq }) => seq === selectors.routineEventSequences[0])?.payload,
    ).not.toHaveProperty("cwd");
  } finally {
    store.close();
  }
});

it("refuses a schema 1 receipt", async () => {
  const { common, head, receipt, restore, run, target } = fixture();
  writeFileSync(
    receipt,
    JSON.stringify({
      cutoverId: ID,
      digest: "a".repeat(64),
      evidenceDigest: "b".repeat(64),
      head,
      id: ID,
      registryRevision: 1,
      restoreDigest: "c".repeat(64),
      restored: restore,
      schema: 1,
    }),
  );
  const before = storeState(target);
  expect(await run(activation(ID, common))).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: compaction-receipt-unsupported\n",
  });
  expect(storeState(target)).toEqual(before);
});

it("refuses unbound or stale proof, unqualified replacements and non-independent paths", async () => {
  const { base, common, layout, receipt, restore, run, selectors, target, writeEvidence } =
    fixture();
  const prepare = ["compaction", "prepare", ...common];
  writeEvidence({ ...selectors, messages: [], routineEventSequences: [] });
  expect(await run(prepare)).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: checkpoint-selection-unqualified\n",
  });
  writeEvidence({
    ...selectors,
    messages: [{ ...selectors.messages[0], replacement: "wrong-ref" }],
  });
  expect(await run(prepare)).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: compaction-message-replacement-unverified\n",
  });
  writeEvidence({ ...selectors, head: { ...selectors.head, hash: "a".repeat(64) } });
  expect(await run(prepare)).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: checkpoint-evidence-mismatch\n",
  });
  writeEvidence();

  const linked = join(restore, "linked-record");
  linkSync(join(target, "journal", "batches", "0000000000000001.json"), linked);
  expect(await run(prepare)).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: compaction-restore-not-independent\n",
  });
  const independent = join(base, "independent");
  cpSync(target, independent, { recursive: true });
  const cleanArgs = common.map((arg) => (arg === restore ? independent : arg));
  const overlap = cleanArgs.map((arg) => (arg === receipt ? join(target, "receipt.json") : arg));
  expect(await run(["compaction", "prepare", ...overlap])).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: compaction-path-overlap\n",
  });
  expect(existsSync(receipt)).toBe(false);
  const prepared = await run(["compaction", "prepare", ...cleanArgs]);
  expect(prepared.code).toBe(EXIT_OK);
  const { id } = JSON.parse(prepared.out) as { id: string };
  updateRegistry(TEST_CLOCK, layout, 1, () => {});
  expect(await run(activation(id, cleanArgs))).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: compaction-evidence-changed\n",
  });
  expect(existsSync(join(target, "journal", "active-checkpoint.json"))).toBe(false);
});

it("activates at the live head after writes that leave the selection unchanged", async () => {
  const current = fixture();
  const { common, head, layout, restore, run, selectors, target } = current;
  const prepared = await run(["compaction", "prepare", ...common]);
  expect(prepared.code, prepared.err).toBe(EXIT_OK);
  const { id } = JSON.parse(prepared.out) as { id: string };
  expect(readFileJournalReservation(target)).toBeUndefined();
  write(layout, (store) => {
    recordSession(store, OWNER, {
      cwd: "/fixture/later",
      harness: "claude",
      key: "after-prepare",
      version: "10.0.0",
    });
    sendMessage(store, SENDER, {
      body: "Later original",
      id: recentId(400),
      intent: "queue",
      to: OWNER.role,
    });
    closeMessage(store, OWNER, recentId(400), { evidence: [REPLACEMENT] });
  });
  const live = openFileJournal(target).events().at(-1)!;
  const activated = await run(activation(id, common));
  expect(activated.code, activated.err).toBe(EXIT_OK);
  expect(JSON.parse(activated.out)).toMatchObject({
    baseHead: head,
    checkpoint: { head: { hash: live.hash, seq: live.seq } },
  });
  expect(readFileJournalReservation(target)).toBeUndefined();
  const { checkpoint } = readFileCheckpointSource(target).previous!;
  expect(
    checkpoint.entries
      .filter(({ reducedDigest }) => reducedDigest !== undefined)
      .map(({ event }) => event.seq)
      .sort((left, right) => left - right),
  ).toEqual(
    [
      selectors.routineEventSequences[0]!,
      checkpoint.entries.find(({ event }) => event.kind === "msg.sent" && event.payload.id === ID)!
        .event.seq,
    ].sort((left, right) => left - right),
  );
  expect(checkpoint.entries.slice(head.seq).every(({ reducedDigest }) => !reducedDigest)).toBe(
    true,
  );
  expect(openFileJournal(restore).events().at(-1)).toMatchObject(head);
  const store = Store.readLayout(TEST_CONTEXT, layout)!;
  try {
    expect(store.verify().head).toEqual({ hash: live.hash, seq: live.seq });
    expect(messageStatus(store, ID, true)).toMatchObject({ bodyExpired: true });
    expect(messageStatus(store, recentId(400), true)).toMatchObject({ body: "Later original" });
  } finally {
    store.close();
  }
});

it("refuses activation when a later write references or reopens a selected original", async () => {
  const writes: readonly ((store: Store) => void)[] = [
    (store) => {
      sendMessage(store, SENDER, {
        body: "Open follow-up",
        id: recentId(401),
        intent: "queue",
        links: [{ kind: "message", ref: ID }],
        to: OWNER.role,
      });
    },
    retainClosed,
  ];
  for (const change of writes) {
    const { common, layout, run, target } = fixture();
    // eslint-disable-next-line no-await-in-loop
    const prepared = await run(["compaction", "prepare", ...common]);
    expect(prepared.code, prepared.err).toBe(EXIT_OK);
    const { id } = JSON.parse(prepared.out) as { id: string };
    write(layout, change);
    const before = storeState(target);
    // eslint-disable-next-line no-await-in-loop
    expect(await run(activation(id, common))).toMatchObject({
      code: EXIT_INVALID,
      err: "coordination-kit: compaction-selection-changed\n",
    });
    expect(storeState(target)).toEqual(before);
    expect(before.reservation).toBeUndefined();
    write(layout, (store) => {
      recordSession(store, OWNER, {
        cwd: "/fixture",
        harness: "claude",
        key: "after-refusal",
        version: "10.0.0",
      });
    });
  }
});

it("reserves writers only during activation and resumes an interrupted activation", async () => {
  const current = fixture();
  const { base, common, layout, receipt, run, target } = current;
  const first = await run(["compaction", "prepare", ...common]);
  expect(first.code, first.err).toBe(EXIT_OK);
  const { id } = JSON.parse(first.out) as { id: string };
  expect(readFileJournalReservation(target)).toBeUndefined();
  const secondPath = join(base, "second-receipt.json");
  const second = await run([
    "compaction",
    "prepare",
    ...common.map((arg) => (arg === receipt ? secondPath : arg)),
  ]);
  expect(second.code, second.err).toBe(EXIT_OK);
  const secondId = (JSON.parse(second.out) as { id: string }).id;
  write(layout, (store) => {
    recordSession(store, OWNER, {
      cwd: "/fixture",
      harness: "claude",
      key: "while-approval-pending",
      version: "10.0.0",
    });
  });

  const foreign = join(base, "foreign-authority-receipt.json");
  const saved = JSON.parse(readFileSync(receipt, "utf8")) as Record<string, unknown>;
  writeFileSync(foreign, JSON.stringify({ ...saved, cutoverId: recentId(302) }));
  const unchanged = storeState(target);
  expect(
    await run(
      activation(
        id,
        common.map((arg) => (arg === receipt ? foreign : arg)),
      ),
    ),
  ).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: compaction-custody-changed: authority\n",
  });
  expect(storeState(target)).toEqual(unchanged);

  const live = openFileJournal(target).events().at(-1)!;
  const request = [
    OTHER_ID,
    "--head-seq",
    String(live.seq),
    "--head-hash",
    live.hash,
    "--registry-revision",
    "1",
  ];
  const other = await run(["compaction", "reserve", ...request]);
  expect(other.code, other.err).toBe(EXIT_OK);
  const reserved = storeState(target);
  expect(await run(activation(id, common))).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: compaction-custody-changed: writer\n",
  });
  expect(storeState(target)).toEqual(reserved);
  const { nonce } = JSON.parse(other.out) as { nonce: string };
  const released = await run(["compaction", "cancel", ...request, "--nonce", nonce]);
  expect(JSON.parse(released.out)).toMatchObject({ released: true, reserved: false });

  // An activation interrupted after its reservation leaves it for the retry to adopt.
  const left = reserveFileJournalHead(target, { id, registryRevision: 1 });
  expect(() => write(layout, () => {})).toThrow("compaction-reserved");
  const activated = await run(activation(id, common));
  expect(activated.code, activated.err).toBe(EXIT_OK);
  expect(JSON.parse(activated.out)).toMatchObject({ checkpoint: { head: left.head } });
  expect(readFileJournalReservation(target)).toBeUndefined();
  const selected = storeState(target);
  expect(
    await run(
      activation(
        secondId,
        common.map((arg) => (arg === receipt ? secondPath : arg)),
      ),
    ),
  ).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: compaction-custody-changed: selection\n",
  });
  expect(storeState(target)).toEqual(selected);
  const selector = join(target, "journal", "active-checkpoint.json");
  const candidate = join(target, "journal", `checkpoint-${id}.json`);
  const files = [selector, candidate].map((file) => ({
    bytes: readFileSync(file),
    stat: statSync(file),
  }));
  expect(await run(activation(id, common))).toEqual(activated);
  for (const [index, file] of [selector, candidate].entries()) {
    expect(readFileSync(file)).toEqual(files[index]!.bytes);
    expect(statSync(file)).toMatchObject({
      ino: files[index]!.stat.ino,
      mtimeMs: files[index]!.stat.mtimeMs,
    });
  }
  write(layout, (store) => {
    expect(messageStatus(store, ID, true)).toMatchObject({ bodyExpired: true });
  });
});

it("rotates three real generations and preserves expired bodies, exact keys and review continuity", async () => {
  const { base, common, layout, receipt, restore, run, selectors, target, writeEvidence } =
    fixture();
  const game = gameLayout(layout, GAME);
  mkdirSync(game.busDir, { recursive: true });
  const cursor = join(game.busDir, "events.cursor");
  writeFileSync(cursor, "cursor fixture");
  writeFileSync(
    layout.routeFile,
    JSON.stringify({
      host: GAME,
      recipient: "game-coordinator",
      schema: 3,
      state: "active",
      targets: [OWNER.role],
    }),
  );
  const first = await run(["compaction", "prepare", ...common]);
  expect(first.code, first.err).toBe(EXIT_OK);
  const firstId = (JSON.parse(first.out) as { id: string }).id;
  expect(await run(activation(firstId, common))).toMatchObject({ code: EXIT_OK });
  const initial = readFileCheckpointSource(target).previous!;
  const firstTombstone = initial.checkpoint.entries.find(({ event }) => event.payload.id === ID)!;
  expect(firstTombstone.reducedDigest).toBeTypeOf("string");
  const originalBatch = join(target, "journal", "batches", "0000000000000001.json");
  const originalBytes = readFileSync(originalBatch);
  let prior = initial;

  for (const index of [0, 1]) {
    // eslint-disable-next-line no-await-in-loop
    await rotate(index);
  }

  async function rotate(index: number) {
    const old = Store.forLayout(TEST_CONTEXT, layout);
    try {
      old.transaction(() => {
        recordSession(old, OWNER, {
          cwd: "/fixture",
          harness: "claude",
          key: `additional-${index}`,
          version: "4.1.1",
        });
        const id = recentId(100 + index);
        sendMessage(old, SENDER, { body: "Later original", id, intent: "queue", to: OWNER.role });
        closeMessage(old, OWNER, id, { evidence: [REPLACEMENT] });
      });
      const durable = fileCheckpointJournal(target);
      const oldBody = old.eventByKey(`msg.sent:${recentId(index)}`)!;
      const close = old.eventByKey(`msg.closed:${recentId(index)}`)!;
      const routine = old.eventByKey(`session.started:recent-${index}`)!;
      const head = old.verify().head;
      const proof = {
        ...selectors,
        head,
        messages: [
          { closeSeq: close.seq, id: recentId(index), owner: OWNER.role, replacement: REPLACEMENT },
        ],
        routineEventSequences: [routine.seq],
      };
      writeEvidence(proof);
      const restored = join(base, `repeat-restore-${index}`);
      const externalReceipt = join(base, `repeat-receipt-${index}.json`);
      cpSync(target, restored, { recursive: true });
      const args = common.map((arg) =>
        arg === restore ? restored : arg === receipt ? externalReceipt : arg,
      );
      const plan = await run(["compaction", "plan"]);
      expect(plan.code, plan.err).toBe(EXIT_OK);
      expect(plan.out).toContain('"reason":"already-compacted"');
      const prepare = ["compaction", "prepare", ...args];
      if (index === 0) {
        const archivedCompanion = retiredFileJournalSnapshot(target, initial.selection).records[0]!;
        const restoredCompanion = join(restored, archivedCompanion.path);
        const saved = readFileSync(restoredCompanion);
        writeFileSync(restoredCompanion, "altered replica");
        expect(await run(prepare)).toMatchObject({
          code: EXIT_INVALID,
          err: "coordination-kit: journal-record-mismatch\n",
        });
        writeFileSync(restoredCompanion, saved);
        writeEvidence({ ...proof, messages: [...proof.messages, ...selectors.messages] });
        expect(await run(prepare)).toMatchObject({
          code: EXIT_INVALID,
          err: "coordination-kit: checkpoint-selection-unqualified\n",
        });
        writeEvidence(proof);
      }
      const result = await run(prepare);
      expect(result.code, result.err).toBe(EXIT_OK);
      const { id } = JSON.parse(result.out) as { id: string };
      const activate = () => run(activation(id, args));
      expect(readFileJournalReservation(durable.path)).toBeUndefined();
      expect(old.transaction(() => old.head())).toEqual(head);
      if (index === 1) {
        old.transaction(() =>
          recordSession(old, OWNER, {
            cwd: "/fixture",
            harness: "claude",
            key: "between-prepare-and-activate",
            version: "10.0.0",
          }),
        );
      }
      if (index === 0) {
        const fence = liveSelection({ layout, selectors: proof, target }, id);
        expect(() =>
          fenceFileJournal(
            durable.path,
            fence,
            () => {},
            () => {
              throw new Error("interrupted");
            },
            undefined,
            durable.baseline,
          ),
        ).toThrow("interrupted");
        expect(() => Store.readLayout(TEST_CONTEXT, layout)).toThrow(
          "checkpoint-selection-pending",
        );
        expect(await activate()).toMatchObject({ code: EXIT_OK });
      } else {
        // Controlled overlap: review reads the current store, activates inside its native
        // survey, then records the exact slot in the newly selected store.
        const slot = Date.parse("2026-11-18T15:30:00Z") / 1000;
        const context = {
          async collect() {
            expect(await activate()).toMatchObject({ code: EXIT_OK });
            return { collection_budget: {}, history: {}, question_state: {}, worker_health: {} };
          },
          env: {},
          layout,
          clock: TEST_CLOCK,
        };
        const reviewed = await storeReview(context, game, slot);
        expect(reviewed.status).toBe("delivered");
        expect(showBrief(TEST_CONTEXT, layout, { slot }).result).toEqual(reviewed);
        expect(await storeReview(context, game, slot)).toEqual(reviewed);
      }
      expect(await activate()).toMatchObject({ code: EXIT_OK });
      expect(() => old.transaction(() => {})).toThrow("journal-corrupt");
      writeEvidence();
      expect(await run(activation(firstId, common))).toMatchObject({
        code: EXIT_INVALID,
        err: "coordination-kit: compaction-custody-changed: selection\n",
      });
      writeEvidence(proof);
      const selected = readFileCheckpointSource(target).previous!;
      expect(selected.checkpoint.predecessor).toEqual(prior.selection);
      expect(selected.checkpoint.entries[firstTombstone.event.seq - 1]).toEqual(firstTombstone);
      for (const entry of prior.checkpoint.entries.filter(
        ({ reducedDigest }) => reducedDigest !== undefined,
      )) {
        expect(selected.checkpoint.entries[entry.event.seq - 1]).toEqual(entry);
      }
      prior = selected;
      const reopened = Store.forLayout(TEST_CONTEXT, layout);
      try {
        expect(reopened.rebuild()).toEqual(reopened.verify());
        expect(messageStatus(reopened, ID, true)).toMatchObject({
          bodyExpired: true,
          state: "handled",
        });
        expect(messageStatus(reopened, recentId(index), true)).toMatchObject({
          bodyExpired: true,
          state: "handled",
        });
        expect(reopened.eventByKey(oldBody.key)).toMatchObject({
          hash: oldBody.hash,
          prevHash: oldBody.prevHash,
          seq: oldBody.seq,
        });
        expect(
          sendMessage(reopened, SENDER, {
            body: "Recent original",
            id: recentId(index),
            intent: "queue",
            to: OWNER.role,
          }).duplicate,
        ).toBe(true);
      } finally {
        reopened.close();
      }
      expect(readFileSync(originalBatch)).toEqual(originalBytes);
      expect(readFileSync(cursor, "utf8")).toBe("cursor fixture");
    } finally {
      old.close();
    }
  }
}, 30_000);

it("plans with a configured all, role or app policy and refuses retired policy commands", async () => {
  const current = fixture(false);
  const { run } = current;
  const { restore } = policyRestore(current);
  const { role, ...terms } = POLICY_TERMS;
  configurePolicies(current, {
    everywhere: { ...terms, all: true },
    "only-app": { ...terms, app: GAME },
    "only-role": { ...terms, role },
  });
  const retired = await Promise.all(
    ["set", "list", "revoke"].map((command) => run(["compaction", "policy", command])),
  );
  expect(retired.map(({ code }) => code)).toEqual([EXIT_USAGE, EXIT_USAGE, EXIT_USAGE]);
  const ids = ["everywhere", "only-app", "only-role"];
  const planned = await Promise.all(
    ids.map(async (id) => {
      const result = await run(["compaction", "plan", "--policy", id, "--restore", restore], "");
      expect(result.code, result.err).toBe(EXIT_OK);
      return JSON.parse(result.out) as unknown;
    }),
  );
  expect(planned).toMatchObject(
    ids.map((id) => ({
      evidence: { policy: { configSha256: expect.stringMatching(CONFIG_SHA256), id } },
    })),
  );
});

it("rejects invalid configured policy selectors and retention terms", async () => {
  const current = fixture(false);
  const { run } = current;
  const { restore } = policyRestore(current);
  const { role, ...terms } = POLICY_TERMS;
  const cases = {
    "no-selector": [terms, "compaction-policy-config-invalid"],
    "two-selectors": [{ ...terms, all: true, role }, "compaction-policy-config-invalid"],
    "unknown-app": [{ ...terms, app: "unregistered-app" }, "compaction-policy-config-invalid"],
    "unknown-role": [{ ...terms, role: "unregistered-role" }, "compaction-policy-config-invalid"],
    "bad-window": [{ ...terms, role, window: 99 }, "compaction-policy-window-invalid"],
    "bad-age": [{ ...terms, role, window: 0, minAgeDays: 1 }, "compaction-policy-age-invalid"],
  } as const;
  configurePolicies(
    current,
    Object.fromEntries(Object.entries(cases).map(([id, [policy]]) => [id, policy])),
  );
  await Promise.all(
    Object.entries(cases).map(async ([id, [, error]]) => {
      expect(await run(["compaction", "plan", "--policy", id, "--restore", restore])).toMatchObject(
        {
          code: EXIT_INVALID,
          err: `coordination-kit: ${error}\n`,
        },
      );
    }),
  );
});

it("plans, prepares and activates under a standing policy without a cohort or run approval", async () => {
  const current = fixture(false, protectedHistory);
  const { layout, run, target, writeEvidence } = current;
  const { common, restore } = policyRestore(current);
  const plan = await planPolicy(current, restore);
  expect(plan.selected).toEqual([ID, OUTSIDE_ID, LEGACY_ID]);
  expect(plan.excluded).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: OPEN_ID, reason: "open-message" }),
      expect.objectContaining({ id: RETAINED_ID, reason: "retained-message" }),
      expect.objectContaining({ id: REFERENCED_ID, reason: "open-message-reference" }),
      expect.objectContaining({ id: LINKER_ID, reason: "open-message" }),
      expect.objectContaining({ id: LEGACY_WORKER_ID, reason: "unknown-operational-reference" }),
      expect.objectContaining({ id: LEGACY_COMPLETE_ID, reason: "operational-body-reference" }),
      expect.objectContaining({ id: LEGACY_OVERLAP_ID, reason: "operational-body-reference" }),
      expect.objectContaining({ id: recentId(99), reason: "within-window" }),
    ]),
  );
  expect(plan.replay).toMatchObject({ removedBodies: 3, stateEquivalent: true });
  expect(plan.cohort).toEqual({ count: 3, sha256: sha256(JSON.stringify(plan.selected)) });
  expect(plan.policy).toMatchObject({
    approval: "user-standing-decision",
    id: "standing-history",
    window: 100,
  });
  expect(plan.evidence).toMatchObject({
    cohort: plan.cohort,
    kind: "closed-history-policy",
    policy: { configSha256: expect.stringMatching(CONFIG_SHA256), id: POLICY_ID },
    policySnapshot: {
      policy: {
        approval: POLICY_TERMS.approval,
        minAgeDays: 0,
        scope: `role:${OWNER.role}`,
        window: 100,
      },
      roles: [OWNER.role],
    },
    schema: 2,
    selected: plan.selected,
  });
  writeEvidence(plan.evidence);
  const cohortMode = ["--cohort", "/nonexistent", "--cohort-sha256", "a".repeat(64)];
  expect(await run(["compaction", "prepare", ...POLICY, ...cohortMode, ...common])).toMatchObject({
    code: EXIT_USAGE,
  });
  const prepared = await run(["compaction", "prepare", ...POLICY, ...common]);
  expect(prepared.code, prepared.err).toBe(EXIT_OK);
  const receipt = JSON.parse(prepared.out) as { id: string; policy: unknown; cohort: unknown };
  expect(receipt.policy).toEqual(plan.evidence.policy);
  expect(receipt.cohort).toEqual(plan.cohort);
  const activate = ["compaction", "activate", ...POLICY, receipt.id, ...common];
  expect(await run([...activate, "--approval", "decision-1"])).toMatchObject({ code: EXIT_USAGE });

  write(layout, (store) => {
    sendMessage(store, SENDER, {
      body: "Later original",
      id: recentId(400),
      intent: "queue",
      to: OWNER.role,
    });
  });
  const activated = await run(activate);
  expect(activated.code, activated.err).toBe(EXIT_OK);
  expect(JSON.parse(activated.out)).toMatchObject({
    approval: "user-standing-decision",
    cohort: plan.cohort,
    id: receipt.id,
    policy: plan.evidence.policy,
  });
  const selected = readFileCheckpointSource(target);
  const body = (id: string) =>
    selected.events.find(
      ({ kind, payload }) => (kind === "msg.sent" || kind === "msg.imported") && payload.id === id,
    )?.payload.body;
  for (const id of [ID, OUTSIDE_ID, LEGACY_ID]) {
    expect(body(id)).toBeUndefined();
  }
  for (const id of [
    OPEN_ID,
    RETAINED_ID,
    REFERENCED_ID,
    LINKER_ID,
    LEGACY_WORKER_ID,
    recentId(99),
  ]) {
    expect(body(id)).toBe(id === recentId(99) ? "Recent original" : BODY);
  }
  expect(body(LEGACY_COMPLETE_ID)).toBe(LEGACY_COMPLETE_BODY);
  expect(body(LEGACY_OVERLAP_ID)).toBe(LEGACY_COMPLETE_BODY);
});

it("previews the exact standing-policy selection without writes or reusable activation evidence", async () => {
  const current = fixture(false, protectedHistory);
  const { layout, receipt, run, target, writeEvidence } = current;
  const { common, restore } = policyRestore(current);
  const before = storeState(target);
  const registry = readFileSync(layout.registryFile);
  const result = await run(["compaction", "plan", ...POLICY], TECH);
  expect(result.code, result.err).toBe(EXIT_OK);
  expect(result.err).toBe("");
  const preview: unknown = JSON.parse(result.out);
  const plan = await planPolicy(current, restore);
  expect(preview).toEqual({
    excluded: plan.excluded,
    head: plan.head,
    kind: "closed-history-compaction-preview",
    policy: plan.policy,
    registryRevision: plan.registryRevision,
    schema: 1,
    selected: [ID, OUTSIDE_ID, LEGACY_ID],
    selectedCount: 3,
    window: plan.window,
  });
  expect(plan.selected).toEqual([ID, OUTSIDE_ID, LEGACY_ID]);
  expect(storeState(target)).toEqual(before);
  expect(readFileSync(layout.registryFile)).toEqual(registry);

  writeEvidence(preview);
  expect(await run(["compaction", "prepare", ...POLICY, ...common])).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: closed-history-evidence-mismatch\n",
    out: "",
  });
  expect(storeState(target)).toEqual(before);
  expect(existsSync(receipt)).toBe(false);
});

it("reports an empty preview and refuses other modes or a changed registry", async () => {
  const current = fixture(false, undefined, 0, "legacy-uncollected");
  const { layout, run, target } = current;
  policyRestore(current, { ...POLICY_TERMS, window: 0 });
  const args = ["compaction", "plan", ...POLICY];
  const before = storeState(target);
  const empty = await run(args);
  expect(empty.code, empty.err).toBe(EXIT_OK);
  expect(JSON.parse(empty.out)).toMatchObject({
    kind: "closed-history-compaction-preview",
    selected: [],
    selectedCount: 0,
    window: 0,
  });
  for (const invalid of [
    [...args, "--cohort", "/unreadable"],
    [...args, "--apply"],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    expect(await run(invalid)).toMatchObject({ code: EXIT_USAGE, out: "" });
  }
  expect(storeState(target)).toEqual(before);

  const generation = await import("../../store/files/compaction/generationSource.ts");
  const capture = generation.readFileCheckpointPreview;
  const changing = vi
    .spyOn(generation, "readFileCheckpointPreview")
    .mockImplementationOnce((root) => {
      const snapshot = capture(root);
      return {
        ...snapshot,
        assertCurrent() {
          snapshot.assertCurrent();
          updateRegistry(TEST_CLOCK, layout, 1, () => {});
        },
      };
    });
  try {
    expect(await run(args)).toEqual({
      code: EXIT_INVALID,
      err: "coordination-kit: compaction-registry-changed\n",
      out: "",
    });
  } finally {
    changing.mockRestore();
  }
  expect(storeState(target)).toEqual(before);
});

it("binds the exact zero-floor receipt, resumes its activation, and clears later closes in another run", async () => {
  const current = fixture(false, undefined, 0, "legacy-uncollected");
  const { base, layout, receipt, run, target, writeEvidence } = current;
  const { busDir } = gameLayout(layout, GAME);
  mkdirSync(busDir, { recursive: true });
  const deployPending = join(busDir, "deploy-pending");
  const pending = `${"a".repeat(40)}\nfixture-work\n`;
  writeFileSync(deployPending, pending);
  const handled = (store: Store, id: string) => {
    sendMessage(store, SENDER, { body: BODY, id, intent: "queue", to: OWNER.role });
    readInbox(store, OWNER);
    closeMessage(store, OWNER, id);
  };
  write(layout, (store) => handled(store, OTHER_ID));
  const { common, restore } = policyRestore(current, { ...POLICY_TERMS, window: 0 });
  const approval = POLICY_TERMS.approval;
  const plan = await planPolicy(current, restore);
  const binding = plan.evidence.policy;
  expect(binding).toEqual({ configSha256: expect.stringMatching(CONFIG_SHA256), id: POLICY_ID });
  expect(plan.window).toBe(0);
  expect(plan.policy).toMatchObject({ approval, minAgeDays: 0, window: 0 });
  expect(plan.selected).toEqual([OTHER_ID]);
  expect(plan.replay).toMatchObject({ removedBodies: 1, stateEquivalent: true });

  const before = storeState(target);
  writeEvidence({ ...plan.evidence, policy: { id: POLICY_ID, configSha256: "0".repeat(64) } });
  const prepare = ["compaction", "prepare", ...POLICY, ...common];
  expect(await run(prepare)).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: closed-history-evidence-mismatch\n",
  });
  expect(storeState(target)).toEqual(before);
  writeEvidence(plan.evidence);
  const prepared = await run(prepare);
  expect(prepared.code, prepared.err).toBe(EXIT_OK);
  const record = JSON.parse(prepared.out) as { id: string };
  expect(record).toMatchObject({
    baseHead: plan.evidence.baseHead,
    cohort: plan.cohort,
    policy: binding,
  });
  expect(readFileJournalReservation(target)).toBeUndefined();

  const later = recentId(303);
  write(layout, (store) => handled(store, later));
  const reservation = reserveFileJournalHead(target, { id: record.id, registryRevision: 1 });
  const activate = ["compaction", "activate", ...POLICY, record.id, ...common];
  const activated = await run(activate);
  expect(activated.code, activated.err).toBe(EXIT_OK);
  expect(JSON.parse(activated.out)).toMatchObject({
    approval,
    checkpoint: { head: reservation.head },
    cohort: plan.cohort,
    policy: binding,
  });
  expect(readFileJournalReservation(target)).toBeUndefined();
  expect(await run(activate)).toEqual(activated);
  const first = readFileCheckpointSource(target);
  expect(
    first.events.find(({ kind, payload }) => kind === "msg.sent" && payload.id === later),
  ).toMatchObject({ payload: { body: BODY } });

  const nextRestore = join(base, "next-zero-restore");
  cpSync(target, nextRestore, { recursive: true });
  const nextCommon = common.map((value) =>
    value === restore
      ? nextRestore
      : value === receipt
        ? join(base, "next-zero-receipt.json")
        : value,
  );
  const nextPlan = await planPolicy(current, nextRestore);
  expect(nextPlan.selected).toEqual([later]);
  expect(nextPlan.evidence.policy).toEqual(binding);
  writeEvidence(nextPlan.evidence);
  const next = await run(["compaction", "prepare", ...POLICY, ...nextCommon]);
  expect(next.code, next.err).toBe(EXIT_OK);
  const nextId = (JSON.parse(next.out) as { id: string }).id;
  expect(await run(["compaction", "activate", ...POLICY, nextId, ...nextCommon])).toMatchObject({
    code: EXIT_OK,
  });
  const second = readFileCheckpointSource(target);
  expect(second.previous!.checkpoint.anchor).toEqual(first.previous!.checkpoint.anchor);
  expect(readFileSync(deployPending, "utf8")).toBe(pending);
  const active = Store.forLayout(TEST_CONTEXT, layout);
  try {
    for (const id of [OTHER_ID, later]) {
      expect(messageStatus(active, id, true)).toMatchObject({
        bodyExpired: true,
        state: "handled",
      });
    }
    expect(messageStatus(active, ID, true)).toMatchObject({ body: BODY, state: "handled" });
  } finally {
    active.close();
  }
});

it("qualifies typed request closure evidence while preserving open, question and free-text references", async () => {
  const closedQuestion = recentId(501);
  const pendingQuestion = recentId(502);
  const freeText = recentId(503);
  const openSibling = recentId(504);
  const current = fixture(false, (store) => {
    request(store, PROSPECTIVE_REQUEST, `message:${OUTSIDE_ID}`);
    closeRequest(store, OWNER, { id: PROSPECTIVE_REQUEST, reason: "Resolved" });
    for (const id of [closedQuestion, pendingQuestion, freeText, openSibling]) {
      sendMessage(store, SENDER, { body: BODY, id, intent: "queue", to: OWNER.role });
      closeMessage(store, OWNER, id, { evidence: [] });
    }
    for (const id of ["question-closed", "question-pending"]) {
      store.append({
        actor: OWNER,
        key: `question.opened:${id}`,
        kind: "question.opened",
        payload: { id, role: OWNER.role },
      });
    }
    store.append({
      actor: OWNER,
      key: "question.cancelled:question-closed",
      kind: "question.cancelled",
      payload: { id: "question-closed", role: OWNER.role },
    });
    request(store, "closed-question-request", `message:${closedQuestion}`, "question-closed");
    closeRequest(store, OWNER, { id: "closed-question-request", reason: "Resolved" });
    request(store, "pending-question-request", `message:${pendingQuestion}`, "question-pending");
    closeRequest(store, OWNER, { id: "pending-question-request", reason: "Resolved" });
    request(store, "free-text-request", `message:${freeText}`);
    closeRequest(store, OWNER, { id: "free-text-request", reason: `Evidence message:${freeText}` });
    request(store, "derived-sibling", `message:${openSibling}`);
    closeRequest(store, OWNER, { id: "derived-sibling", reason: "Resolved" });
    request(store, "still-open-sibling", `message:${openSibling}`);
  });
  const { restore } = policyRestore(current);
  const plan = await planPolicy(current, restore);
  expect(plan.selected).toEqual([ID, OUTSIDE_ID, closedQuestion]);
  for (const id of [pendingQuestion, freeText, openSibling]) {
    expect(plan.excluded).toContainEqual(
      expect.objectContaining({ id, reason: "canonical-message-reference" }),
    );
  }
  expect(plan.replay).toMatchObject({ removedBodies: 3, stateEquivalent: true });
});

it.each(["changed", "deleted"] as const)(
  "refuses prepare and activation when the configured policy is %s",
  async (change) => {
    const current = fixture(false);
    const { base, run, target, writeEvidence } = current;
    const { common, restore } = policyRestore(current);
    expect(
      await run(["compaction", "plan", "--policy", "absent-policy", "--restore", restore]),
    ).toMatchObject({
      code: EXIT_INVALID,
      err: "coordination-kit: compaction-policy-missing\n",
    });
    writeEvidence((await planPolicy(current, restore)).evidence);
    const prepared = await run(["compaction", "prepare", ...POLICY, ...common]);
    expect(prepared.code, prepared.err).toBe(EXIT_OK);
    const { id } = JSON.parse(prepared.out) as { id: string };
    const another = common.map((value) =>
      value === current.receipt ? join(base, "another-receipt.json") : value,
    );
    configurePolicies(
      current,
      change === "changed" ? { [POLICY_ID]: { ...POLICY_TERMS, window: 120 } } : {},
    );
    const before = storeState(target);
    expect(await run(["compaction", "prepare", ...POLICY, ...another])).toMatchObject({
      code: EXIT_INVALID,
    });
    expect(await run(["compaction", "activate", ...POLICY, id, ...common])).toMatchObject({
      code: EXIT_INVALID,
    });
    expect(storeState(target)).toEqual(before);
    expect(existsSync(join(base, "another-receipt.json"))).toBe(false);
  },
);

it.each(["changed", "deleted"] as const)(
  "resumes the exact fenced activation after its configured policy is %s",
  async (change) => {
    const current = fixture(false);
    const { layout, receipt, run, target, writeEvidence } = current;
    const { common, restore } = policyRestore(current);
    const plan = await planPolicy(current, restore);
    writeEvidence(plan.evidence);
    const prepared = await run(["compaction", "prepare", ...POLICY, ...common]);
    expect(prepared.code, prepared.err).toBe(EXIT_OK);
    const receiptBytes = readFileSync(receipt, "utf8");
    const savedReceipt = JSON.parse(receiptBytes) as { evidenceDigest: string; id: string };
    const { id } = savedReceipt;
    const selection = liveSelection(current, id, plan);
    expect(() =>
      fenceFileJournal(
        target,
        selection,
        () => {},
        () => {
          throw new Error("interrupted");
        },
      ),
    ).toThrow("interrupted");
    expect(() => Store.readLayout(TEST_CONTEXT, layout)).toThrow("checkpoint-selection-pending");

    configurePolicies(
      current,
      change === "changed" ? { [POLICY_ID]: { ...POLICY_TERMS, window: 120 } } : {},
    );
    const fenced = storeState(target);
    const activate = (activationId: string) =>
      run(["compaction", "activate", ...POLICY, activationId, ...common]);
    expect(await activate(recentId(302))).toMatchObject({ code: EXIT_INVALID });
    const snapshot = plan.evidence.policySnapshot as {
      policy: { approval: string; window: number };
      roles: string[];
    };
    writeEvidence({
      ...plan.evidence,
      policySnapshot: { ...snapshot, policy: { ...snapshot.policy, window: 120 } },
    });
    expect(await activate(id)).toMatchObject({
      code: EXIT_INVALID,
      err: "coordination-kit: closed-history-evidence-mismatch\n",
    });
    expect(storeState(target)).toEqual(fenced);

    // Change the approval and keep the proof and receipt internally consistent.
    const substitutedSnapshot = {
      ...snapshot,
      policy: { ...snapshot.policy, approval: "substituted-approval" },
    };
    const substitutedPolicy = {
      configSha256: sha256(canonicalJson(substitutedSnapshot)),
      id: POLICY_ID,
    };
    const substitutedEvidence = {
      ...plan.evidence,
      policy: substitutedPolicy,
      policySnapshot: substitutedSnapshot,
    };
    writeEvidence(substitutedEvidence);
    writeFileSync(
      receipt,
      canonicalJson({
        ...savedReceipt,
        evidenceDigest: sha256(canonicalJson(substitutedEvidence)),
        policy: substitutedPolicy,
      }),
    );
    expect(await activate(id)).toMatchObject({
      code: EXIT_INVALID,
      err: "coordination-kit: checkpoint-fence-mismatch\n",
    });
    expect(storeState(target)).toEqual(fenced);

    writeFileSync(receipt, receiptBytes);
    writeEvidence(plan.evidence);
    const resumed = await activate(id);
    expect(resumed).toMatchObject({ code: EXIT_OK, err: "" });
    expect(JSON.parse(resumed.out)).toMatchObject({
      approval: POLICY_TERMS.approval,
      checkpoint: { digest: selection.digest, head: selection.head },
      id,
      policy: plan.evidence.policy,
    });
    expect(readFileCheckpointSource(target).previous?.checkpoint.policyEvidenceDigest).toBe(
      savedReceipt.evidenceDigest,
    );
    expect(await activate(id)).toEqual(resumed);
    write(layout, (store) => {
      expect(messageStatus(store, ID, true)).toMatchObject({ bodyExpired: true });
    });
  },
);
