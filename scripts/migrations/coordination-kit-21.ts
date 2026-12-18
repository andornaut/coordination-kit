// CLEANUP (added 2026-12-18): remove once every store an earlier release wrote has been rewritten.
//
// Rewrite the store of a root written by Coordination Kit 20 into a fresh Coordination Kit 21
// journal, once, while no session, runner or wake channel server is running:
//
//   node scripts/migrations/coordination-kit-21.ts --root ROOT
//
// The new journal holds the events of open records in their current kinds, as `store prune`
// keeps them. Historical kinds are converted or dropped. The registry loses the fields Coordination
// Kit 21 refuses. The script refuses, and names each, a configuration Coordination Kit 21 refuses,
// an open store-only proposal, an active imported or policy hold, an unknown event kind and a skill
// layout it cannot fix, before it changes anything. In the root and each app checkout it moves
// every project skill into `.agents/skills`, links `.claude/skills` to it, and removes Coordination
// Kit's skill copies, its retired skills, its sync manifests and the `.codex/skills` duplicates;
// the next `role join` installs the managed skills. Each project commits the changes. The Codex
// wake receipts go with the wake history.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";

import { loadLayout } from "../../src/core/configuration/layout.ts";
import { writeJsonDurable } from "../../src/core/files/durable.ts";
import { readRegistry } from "../../src/registry/store.ts";
import { READ_ONLY_CLOCK, rechain, Store, storePath } from "../../src/store/db.ts";
import { openFileJournal } from "../../src/store/files/journal.ts";
import { codexReceiptDirectory } from "../../src/store/messages/codexReceipts.ts";
import { liveEvent } from "../../src/store/maintenance/prune.ts";
import type { JsonObject, StoredEvent } from "../../src/store/types.ts";
import { isMain } from "../run.ts";

const MARKER = "coordination-authority.json";
const SKILL_MANIFEST = ".coordination-kit.json";

class Refusal extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(problems.join("; "));
    this.problems = problems;
  }
}

interface Entry {
  readonly event: StoredEvent;
  /** A checkpoint left the event out of every projection. */
  readonly retired: boolean;
  /** A checkpoint reduced the payload, which no longer matches the recorded hash. */
  readonly reduced: boolean;
}

function readJsonFile(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function batchEvents(directory: string): StoredEvent[] {
  if (!existsSync(directory)) {
    return [];
  }
  return readdirSync(directory)
    .filter((name) => /^\d{16}\.json$/.test(name))
    .sort()
    .flatMap((name) => readJsonFile(join(directory, name)).events as StoredEvent[]);
}

/** Every recorded event: the selected checkpoint's entries, then its tail, or the plain journal. */
export function readEarlierJournal(coordination: string): Entry[] {
  const journal = join(coordination, "journal");
  const selector = join(journal, "active-checkpoint.json");
  const entries: Entry[] = [];
  let batches = join(journal, "batches");
  if (existsSync(selector)) {
    const { id } = readJsonFile(selector) as { id: string };
    const checkpoint = readJsonFile(join(journal, `checkpoint-${id}.json`));
    for (const entry of checkpoint.entries as Record<string, unknown>[]) {
      entries.push({
        event: entry.event as StoredEvent,
        reduced: entry.reducedDigest !== undefined,
        retired: entry.transportRetired === true,
      });
    }
    batches = join(journal, `tail-${id}`, "journal", "batches");
  }
  for (const event of batchEvents(batches)) {
    entries.push({ event, reduced: false, retired: false });
  }
  entries.forEach(({ event }, offset) => {
    if (event.seq !== offset + 1) {
      throw new Error(`the journal is not contiguous at seq ${offset + 1}`);
    }
  });
  return entries;
}

/** Kinds Coordination Kit 21 replays, kept as recorded. */
const KEPT = new Set([
  "handoff.opened",
  "handoff.ready",
  "handoff.state",
  "hold.released",
  "hold.set",
  "name.renamed",
  "question.answer-recorded",
  "question.answer-work",
  "question.answered",
  "question.cancelled",
  "question.projection",
  "session.started",
  "store.upgraded",
  "work.blocked",
  "work.finished",
  "work.ready",
  "work.started",
  "work.unblocked",
]);

/**
 * Historical kinds with nothing left to replay, message history the open messages replace, and
 * transport no session waits on in the window.
 */
const DROPPED = new Set([
  "artifact.closed",
  "artifact.tracked",
  "bus.complete",
  "bus.event",
  "compaction.policy-set",
  "handoff.active",
  "hold.imported",
  "hold.policy-released",
  "hold.policy-set",
  "inbox.read",
  "msg.closed",
  "msg.collected",
  "msg.decision",
  "msg.retained",
  "notice.consumed",
  "notice.released",
  "question.native-linked",
  "question.native-reasked",
  "reminder.claimed",
  "reminder.settled",
  "request.closed",
  "request.imported",
  "review.brief",
  "store.cutover",
  "store.retired",
  "wake.claimed",
  "wake.coalesced",
  "wake.completed",
  "wake.guarded",
  "wake.rearmed",
  "work.evidence",
  "work.retained",
]);

interface MessageState {
  readonly original: StoredEvent;
  state: string;
  deliveredAt: string | null;
}

const OPEN = new Set(["sent", "delivered"]);

/** Each message's state as Coordination Kit 20 replays it. */
function messageStates(entries: readonly Entry[]): Map<string, MessageState> {
  const messages = new Map<string, MessageState>();
  const collect = (id: unknown, role: unknown, at: string) => {
    const message = typeof id === "string" ? messages.get(id) : undefined;
    if (message !== undefined && message.original.payload.to === role && OPEN.has(message.state)) {
      message.deliveredAt ??= at;
      message.state = "delivered";
    }
  };
  for (const { event, retired } of entries) {
    const { kind, payload } = event;
    if (retired) {
      continue;
    }
    if (kind === "msg.sent" || kind === "msg.imported") {
      const recorded = kind === "msg.imported" ? (payload.state as string) : "sent";
      const state = recorded === "retained" ? "delivered" : recorded;
      const deliveredAt =
        kind === "msg.imported" ? ((payload.deliveredAt as string | null) ?? null) : null;
      messages.set(payload.id as string, { deliveredAt, original: event, state });
    } else if (kind === "msg.collected") {
      collect(payload.id, payload.role, event.at);
    } else if (kind === "inbox.read") {
      for (const id of (payload.delivered as unknown[] | undefined) ?? []) {
        collect(id, payload.role, event.at);
      }
    } else if (kind === "msg.retained" || kind === "msg.closed") {
      const message = messages.get(payload.id as string);
      if (message !== undefined) {
        message.state = kind === "msg.retained" ? "delivered" : (payload.state as string);
        if (kind === "msg.retained") {
          message.deliveredAt ??= event.at;
        }
      }
    }
  }
  return messages;
}

/** An open message as `msg send` writes it, followed by its collection when delivered. */
function openMessage({ deliveredAt, original, state }: MessageState): StoredEvent[] {
  const { payload } = original;
  const id = payload.id as string;
  const to = payload.to as string;
  const sent: JsonObject = {
    ...(payload.body === undefined ? {} : { body: payload.body }),
    bodySha256: payload.bodySha256 ?? null,
    createdAt: payload.createdAt ?? original.at,
    from: payload.from ?? null,
    id,
    ...(payload.intent === undefined ? {} : { intent: payload.intent }),
    links: payload.links ?? [],
    to,
  };
  const events = [{ ...original, key: `msg.sent:${id}`, kind: "msg.sent", payload: sent }];
  if (state === "delivered") {
    events.push({
      ...original,
      actor: { nativeId: null, role: to },
      at: deliveredAt ?? original.at,
      key: `msg.collected-local:${id}`,
      kind: "msg.collected",
      payload: { id, role: to },
    });
  }
  return events;
}

/** Whether the work file of `id` in `app` (the root app when null) exists. */
export type HasWorkFile = (app: string | null, id: string) => boolean;

/** The proposals still open (not closed or landed) that have no work file. */
function openProposals(entries: readonly Entry[], hasWorkFile: HasWorkFile): string[] {
  const open = new Map<string, { app: string | null; open: boolean }>();
  for (const { event } of entries) {
    if (event.kind.startsWith("project-task.")) {
      const id = event.payload.id as string;
      const app = (event.payload.app as string | undefined) ?? open.get(id)?.app ?? null;
      open.set(id, {
        app,
        open: event.kind !== "project-task.closed" && event.kind !== "project-task.landed",
      });
    }
  }
  return [...open]
    .filter(([id, proposal]) => proposal.open && !hasWorkFile(proposal.app, id))
    .map(([id]) => id);
}

/**
 * Each item's last `verified` or `merged` commit from its `work.evidence` events, which held the
 * released commit before `work.finished` recorded it as `sha`.
 */
function verifiedCommits(entries: readonly Entry[]): Map<string, string> {
  const commits = new Map<string, string>();
  for (const { event, retired } of entries) {
    const { kind, payload } = event;
    if (
      !retired &&
      kind === "work.evidence" &&
      (payload.stage === "verified" || payload.stage === "merged") &&
      typeof payload.sha === "string"
    ) {
      commits.set(`${payload.repository as string}\n${payload.id as string}`, payload.sha);
    }
  }
  return commits;
}

function activeHistoricalHolds(entries: readonly Entry[]): string[] {
  const active = new Map<string, boolean>();
  const closed = ["answered", "cancelled", "cleared", "closed", "released", "superseded"];
  for (const { event } of entries) {
    const id = (event.payload.id as string | undefined) ?? event.key;
    if (event.kind === "hold.imported") {
      active.set(id, !closed.includes(event.payload.state as string));
    } else if (event.kind === "hold.policy-set") {
      active.set(id, true);
    } else if (
      (event.kind === "hold.policy-released" || event.kind === "hold.released") &&
      active.has(id)
    ) {
      active.set(id, false);
    }
  }
  return [...active].filter(([, value]) => value).map(([id]) => id);
}

/** The events of open records in current kinds, in journal order and renumbered from seq 1. */
export function convertJournal(
  entries: readonly Entry[],
  hasWorkFile: HasWorkFile = () => false,
): StoredEvent[] {
  const problems = [
    ...openProposals(entries, hasWorkFile).map((id) => `open store-only proposal ${id}`),
    ...activeHistoricalHolds(entries).map((id) => `active imported or policy hold ${id}`),
  ];
  const messages = messageStates(entries);
  const commits = verifiedCommits(entries);
  const converted: StoredEvent[] = [];
  for (const { event, reduced, retired } of entries) {
    const { kind } = event;
    if (retired) {
      continue;
    }
    if (kind === "msg.sent" || kind === "msg.imported") {
      const message = messages.get(event.payload.id as string)!;
      if (message.original === event && OPEN.has(message.state)) {
        converted.push(...openMessage(message));
      }
    } else if (kind === "question.opened") {
      const { codex, dependsOn, ...rest } = event.payload as Record<string, JsonObject>;
      const legacy = codex?.dependsOn;
      converted.push({
        ...event,
        payload: {
          ...rest,
          ...(codex === undefined ? {} : { codex: { thread: codex.thread! } }),
          ...(dependsOn === undefined && legacy === undefined
            ? {}
            : { dependsOn: dependsOn ?? legacy! }),
        },
      });
    } else if (kind === "work.finished") {
      const { payload } = event;
      const commit = commits.get(`${payload.repository as string}\n${payload.id as string}`);
      const done = (payload.status ?? "done") === "done";
      converted.push(
        done && payload.sha == null && commit !== undefined
          ? { ...event, payload: { ...payload, sha: commit } }
          : event,
      );
    } else if (kind === "session.started" && reduced) {
      // A reduced session start replays as nothing.
    } else if (KEPT.has(kind) || kind.startsWith("project-task.")) {
      converted.push(event);
    } else if (!DROPPED.has(kind)) {
      problems.push(`unknown event kind ${kind} at seq ${event.seq}`);
    }
  }
  if (problems.length > 0) {
    throw new Refusal(problems);
  }
  // Replaying the converted events checks that Coordination Kit 21 reads them.
  const chained = rechain(converted);
  const store = Store.fromEvents(READ_ONLY_CLOCK, chained);
  try {
    return rechain(chained.filter(liveEvent(store)));
  } finally {
    store.close();
  }
}

/** The registry without the role and transfer fields Coordination Kit 21 refuses. */
function stripRegistry(path: string): string[] {
  if (!existsSync(path)) {
    return [];
  }
  const registry = readJsonFile(path);
  const stripped: string[] = [];
  const roles = (registry.roles ?? {}) as Record<string, Record<string, unknown>>;
  for (const [key, role] of Object.entries(roles)) {
    for (const field of ["worktree", "duties"]) {
      if (field in role) {
        delete role[field];
        stripped.push(`/roles/${key}/${field}`);
      }
    }
    const activation = role.activation as Record<string, unknown> | undefined;
    if (activation !== undefined && "checkpoint" in activation) {
      delete activation.checkpoint;
      stripped.push(`/roles/${key}/activation/checkpoint`);
    }
  }
  const transfers = (registry.transfers ?? []) as Record<string, unknown>[];
  transfers.forEach((transfer, index) => {
    if ("checkpoint" in transfer) {
      delete transfer.checkpoint;
      stripped.push(`/transfers/${index}/checkpoint`);
    }
  });
  if (stripped.length > 0) {
    writeJsonDurable(path, registry);
  }
  return stripped;
}

export interface MigrationResult {
  readonly schema: 1;
  readonly migrated: boolean;
  readonly events: { readonly before: number; readonly after: number };
  readonly registry: readonly string[];
  readonly skills: SkillChanges;
  /** Codex wake receipts and locks removed. */
  readonly wakeReceipts: number;
}

/** The skills Coordination Kit installs, which `role join` reinstalls in `.agents/skills`. */
const MANAGED_SKILLS = ["coordination-lifecycle", "coordination-session"];
/** The skills earlier releases installed and none installs now. */
const RETIRED_SKILLS = [
  "agent-cleanup",
  "coordination-handoff",
  "coordination-recovery",
  "coordination-status",
  "coordination-work-review",
];
const KIT_SKILLS = new Set([...MANAGED_SKILLS, ...RETIRED_SKILLS]);
const SHARED_SKILLS = ".agents/skills";
const CLAUDE_SKILLS = ".claude/skills";
const CODEX_SKILLS = ".codex/skills";
const CLAUDE_LINK = "../.agents/skills";

/** The skill layout changes, as absolute paths. */
export interface SkillChanges {
  readonly removed: string[];
  readonly moved: { readonly from: string; readonly to: string }[];
  readonly linked: string[];
  /** Entries left in `.codex/skills`, which the project resolves. */
  readonly kept: string[];
}

type SkillStep =
  | { readonly kind: "remove"; readonly path: string }
  | { readonly kind: "move"; readonly from: string; readonly to: string }
  | { readonly kind: "link"; readonly path: string; readonly target: string }
  /** Remove the folder at `path` if it is empty. */
  | { readonly kind: "prune"; readonly path: string };

interface SkillPlan {
  readonly problems: string[];
  readonly steps: SkillStep[];
  readonly kept: string[];
}

const entryAt = (path: string) => lstatSync(path, { throwIfNoEntry: false });

/** Whether `path` is `base` or inside it. */
function within(base: string, path: string): boolean {
  return path === base || path.startsWith(base + sep);
}

/** Whether the link at `path` points, by its text, into one of `folders`. */
function linksInto(path: string, folders: readonly string[]): boolean {
  const target = resolve(dirname(path), readlinkSync(path));
  return folders.some((folder) => within(folder, target));
}

/** Whether the entries at `a` and `b` hold the same files, bytes and link texts. */
function sameTree(a: string, b: string): boolean {
  const [left, right] = [entryAt(a)!, entryAt(b)!];
  if (left.isSymbolicLink() || right.isSymbolicLink()) {
    return left.isSymbolicLink() && right.isSymbolicLink() && readlinkSync(a) === readlinkSync(b);
  }
  if (left.isDirectory() || right.isDirectory()) {
    const names = readdirSync(a).sort();
    return (
      left.isDirectory() &&
      right.isDirectory() &&
      names.join("\n") === readdirSync(b).sort().join("\n") &&
      names.every((name) => sameTree(join(a, name), join(b, name)))
    );
  }
  return readFileSync(a).equals(readFileSync(b));
}

/**
 * The changes that give `checkout` the current skill layout: every skill once in `.agents/skills`,
 * `.claude/skills` a link to it, and no Coordination Kit copies or duplicate links. Links move
 * unchanged, since the three skill folders sit at the same depth.
 */
function planSkills(checkout: string): SkillPlan {
  const shared = join(checkout, SHARED_SKILLS);
  const claude = join(checkout, CLAUDE_SKILLS);
  const codex = join(checkout, CODEX_SKILLS);
  const plan: SkillPlan = { kept: [], problems: [], steps: [] };
  const remove = (path: string) => plan.steps.push({ kind: "remove", path });
  /** Where each name in `.agents/skills` comes from once the moves are done. */
  const sources = new Map<string, string>();
  const adopt = (path: string, name: string) => {
    const existing = sources.get(name);
    if (existing === undefined) {
      sources.set(name, path);
      plan.steps.push({ from: path, kind: "move", to: join(shared, name) });
    } else if (sameTree(existing, path)) {
      remove(path);
    } else {
      plan.problems.push(`${path} differs from ${existing}`);
    }
  };
  const folder = (path: string) => {
    const entry = entryAt(path);
    if (entry !== undefined && !entry.isDirectory()) {
      const kind = entry.isSymbolicLink() ? `a link to ${readlinkSync(path)}` : "not a folder";
      plan.problems.push(`${path} is ${kind}`);
    }
    return entry?.isDirectory() === true;
  };

  if (folder(shared)) {
    for (const name of readdirSync(shared).sort()) {
      if (name === SKILL_MANIFEST || RETIRED_SKILLS.includes(name)) {
        remove(join(shared, name));
      } else {
        sources.set(name, join(shared, name));
      }
    }
  }
  const claudeEntry = entryAt(claude);
  if (claudeEntry?.isSymbolicLink() === true) {
    if (resolve(dirname(claude), readlinkSync(claude)) !== shared) {
      plan.problems.push(`${claude} links to ${readlinkSync(claude)}, not ${CLAUDE_LINK}`);
    }
  } else if (folder(claude)) {
    for (const name of readdirSync(claude).sort()) {
      const path = join(claude, name);
      if (name === SKILL_MANIFEST || KIT_SKILLS.has(name)) {
        remove(path);
      } else if (entryAt(path)!.isSymbolicLink() && linksInto(path, [shared])) {
        remove(path);
      } else if (entryAt(path)!.isSymbolicLink() && linksInto(path, [claude])) {
        plan.problems.push(`${path} links into ${claude}, which becomes a link`);
      } else {
        adopt(path, name);
      }
    }
    plan.steps.push(
      { kind: "prune", path: claude },
      { kind: "link", path: claude, target: CLAUDE_LINK },
    );
  }
  const codexEntry = entryAt(codex);
  if (codexEntry?.isSymbolicLink() === true) {
    if (linksInto(codex, [shared, claude])) {
      remove(codex);
    } else {
      plan.kept.push(codex);
    }
  } else if (codexEntry?.isDirectory() === true) {
    for (const name of readdirSync(codex).sort()) {
      const path = join(codex, name);
      const entry = entryAt(path)!;
      if (name === SKILL_MANIFEST || (KIT_SKILLS.has(name) && !entry.isFile())) {
        remove(path);
      } else if (entry.isSymbolicLink() && linksInto(path, [shared, claude])) {
        remove(path);
      } else if (entry.isDirectory()) {
        adopt(path, name);
      } else {
        plan.kept.push(path);
      }
    }
    plan.steps.push({ kind: "prune", path: codex });
  }
  plan.steps.push({ kind: "prune", path: dirname(codex) });
  return plan;
}

/** Apply the planned steps and report each change. */
function applySkills(plans: readonly SkillPlan[]): SkillChanges {
  const changes: SkillChanges = {
    kept: plans.flatMap(({ kept }) => kept),
    linked: [],
    moved: [],
    removed: [],
  };
  for (const step of plans.flatMap(({ steps }) => steps)) {
    if (step.kind === "remove") {
      rmSync(step.path, { recursive: true });
      changes.removed.push(step.path);
    } else if (step.kind === "move") {
      mkdirSync(dirname(step.to), { recursive: true });
      renameSync(step.from, step.to);
      changes.moved.push({ from: step.from, to: step.to });
    } else if (step.kind === "link") {
      mkdirSync(resolve(dirname(step.path), step.target), { recursive: true });
      symlinkSync(step.target, step.path);
      changes.linked.push(step.path);
    } else if (entryAt(step.path)?.isDirectory() === true && readdirSync(step.path).length === 0) {
      rmdirSync(step.path);
      changes.removed.push(step.path);
    }
  }
  return changes;
}

/** Rewrite the store under `root`, or report that it has none to rewrite. */
export function migrate(root: string): MigrationResult {
  let layout;
  try {
    layout = loadLayout(root);
  } catch (error) {
    throw new Refusal([error instanceof Error ? error.message : String(error)]);
  }
  const state = layout.varDir;
  const coordination = storePath(layout);
  const checkouts = new Set([
    layout.root,
    ...Object.values(layout.config.apps).map(({ path }) => resolve(layout.root, path)),
  ]);
  const plans = [...checkouts].map(planSkills);
  const skillProblems = plans.flatMap(({ problems }) => problems);
  if (!existsSync(join(state, MARKER))) {
    if (skillProblems.length > 0) {
      throw new Refusal(skillProblems);
    }
    return {
      events: { after: 0, before: 0 },
      migrated: false,
      registry: [],
      schema: 1,
      skills: applySkills(plans),
      wakeReceipts: 0,
    };
  }
  const entries = readEarlierJournal(coordination);
  let events: StoredEvent[];
  try {
    events = convertJournal(entries, (app, id) => {
      const path = app === null ? "." : layout.config.apps[app]?.path;
      return path !== undefined && existsSync(join(layout.root, path, "docs", "work", `${id}.md`));
    });
  } catch (error) {
    throw error instanceof Refusal ? new Refusal([...skillProblems, ...error.problems]) : error;
  }
  if (skillProblems.length > 0) {
    throw new Refusal(skillProblems);
  }
  const fresh = `${coordination}.21`;
  rmSync(fresh, { force: true, recursive: true });
  openFileJournal(fresh).withWriter((writer) => writer.commit(events));
  Store.open(READ_ONLY_CLOCK, fresh).close();
  const registry = stripRegistry(layout.registryFile);
  readRegistry(layout);
  const earlier = `${coordination}.20`;
  renameSync(coordination, earlier);
  renameSync(fresh, coordination);
  for (const name of readdirSync(state)) {
    if (name.startsWith("checkout-rebind") || name.startsWith("coordination-authority")) {
      unlinkSync(join(state, name));
    }
  }
  rmSync(earlier, { force: true, recursive: true });
  // The rewrite keeps no wake, so no stored completion will ever match a Codex wake receipt.
  const receipts = codexReceiptDirectory(layout);
  let wakeReceipts = 0;
  for (const name of existsSync(receipts) ? readdirSync(receipts) : []) {
    if (/^[0-9a-f-]{36}\.json(\.lock)?$/.test(name)) {
      unlinkSync(join(receipts, name));
      wakeReceipts += 1;
    }
  }
  return {
    events: { after: events.length, before: entries.length },
    migrated: true,
    registry,
    schema: 1,
    skills: applySkills(plans),
    wakeReceipts,
  };
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: { root: { type: "string" } }, strict: true });
  if (values.root === undefined || !lstatSync(values.root, { throwIfNoEntry: false })) {
    console.error("coordination-kit-21: --root ROOT names the root to migrate");
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(migrate(resolve(values.root))));
    } catch (error) {
      const problems = error instanceof Refusal ? error.problems : [String(error)];
      for (const problem of problems) {
        console.error(`coordination-kit-21: ${problem}`);
      }
      process.exitCode = error instanceof Refusal ? 3 : 1;
    }
  }
}
