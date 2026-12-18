// Portable item history. Only these fields cross the repository boundary. Local events keep
// their original identity, private references, ordering, and links to operational records.
import { OPERATOR } from "../core/address.ts";
import { GIT_OBJECT_ID, SHA256_HEX } from "../core/ids.ts";
import type { Store } from "../store/db.ts";
import { canonicalJson, sha256 } from "../store/eventCodec.ts";
import { PROJECT_TASK_KINDS, QUALIFIED_TASK } from "../store/projects/tasks.ts";
import { renamePayload, type Renames } from "../store/renames.ts";
import { type JsonObject, ReasonedStoreError, ROLE, StoreError } from "../store/types.ts";
import { legacyProposalApp } from "../store/upgrade.ts";
import { checkRef, FINISH_STATUSES, SHA, workText } from "../store/work-records/work.ts";
import { ITEM_ID } from "./apps.ts";

export interface Entry {
  at: string;
  kind: string;
  role: string | null;
  data: JsonObject;
}
export interface Item {
  schema: 1;
  repository: string;
  id: string;
  entries: Entry[];
}
export type Journal = Map<string, Item>;
/**
 * The shared fields of each shared kind. `work.evidence`, which Coordination Kit 21 no longer
 * records, is neither exported nor imported: `isShared` drops it from journals read from Git.
 */
const fields: Record<string, string[]> = {
  "project-task.approved": ["owner", "approval"],
  "project-task.closed": ["owner", "state", "approval", "reason"],
  "project-task.dependency-replaced": [
    "owner",
    "dependency",
    "replacement",
    "dependsOn",
    "approval",
  ],
  "project-task.landed": ["owner", "headSha", "landedSha", "evidence"],
  "project-task.merged": ["owner", "headSha", "landedSha"],
  "project-task.proposed": ["owner", "title", "scope", "dependsOn", "aiReview"],
  "project-task.ready": ["owner", "candidate", "policyRefresh", "revision"],
  "project-task.review-approved": ["owner", "headSha", "approval"],
  "project-task.review-linked": ["owner", "headSha", "url", "number"],
  "project-task.started": ["owner"],
  "work.blocked": ["blockOwner"],
  "work.finished": ["owner", "status", "successors", "sha"],
  "work.ready": [],
  "work.started": ["owner", "parent"],
  "work.unblocked": [],
};

/** Whether entries of `kind` cross the repository boundary. */
export function isShared(kind: string): boolean {
  return Object.hasOwn(fields, kind);
}

/** An invalid journal item, naming the item and the rule it breaks. */
function invalid(id: string, rule: string): never {
  throw new ReasonedStoreError("work-journal-invalid", `${id}: ${rule}`);
}

function check(condition: unknown, id: string, rule: string): asserts condition {
  if (!condition) {
    invalid(id, rule);
  }
}

const digest = (value: unknown) => sha256(canonicalJson(value));
const localPath = /\bfile:\/|(?:^|[\s:(])\/(?:home|Users|tmp|run|var|root)\//;

/** Shared text: one public line without a machine-local path. */
function safe(value: unknown, id: string, name: string): asserts value is string {
  check(typeof value === "string" && !localPath.test(value), id, `${name} names a local path`);
  try {
    workText(value, "invalid");
  } catch (error) {
    if (error instanceof StoreError) {
      invalid(id, `${name} is not one public line`);
    }
    throw error;
  }
}

function portableEvidence(value: JsonObject) {
  const evidence = value.evidence;
  return typeof evidence === "string" && localPath.test(evidence)
    ? { ...value, evidence: "local-only" }
    : value;
}

function pick(input: JsonObject, names: string[]): JsonObject {
  return Object.fromEntries(
    names.filter((k) => input[k] !== undefined).map((k) => [k, input[k]]),
  ) as JsonObject;
}

function portable(kind: string, payload: JsonObject): JsonObject {
  const data = pick(payload, fields[kind]!);
  const nested: Record<string, string[]> = {
    approval: ["kind", "ref"],
    candidate: [
      "baseSha",
      "branch",
      "evidence",
      "headSha",
      "policySha",
      "review",
      "summary",
      "targetPolicySha",
    ],
    parent: ["repository", "id"],
  };
  const result = { ...data };
  for (const [key, names] of Object.entries(nested)) {
    if (data[key] != null) {
      const field = pick(data[key] as JsonObject, names);
      result[key] = key === "candidate" ? portableEvidence(field) : field;
    }
  }
  return kind === "project-task.landed" ? portableEvidence(result) : result;
}

/**
 * The app's items from the local store. A store-proposed item belongs to the app its proposal
 * records; one proposed before Coordination Kit 20 belongs to the app `legacyProposalApp` binds.
 */
export function localItems(
  store: Store,
  repository: string,
  options: { readonly rootApp: string | null },
): Journal {
  const items: Journal = new Map();
  const legacyApp = legacyProposalApp(store, options.rootApp);
  const taskApps = new Map<string, string | null>();
  for (const event of store.events({ kinds: Object.keys(fields) })) {
    const { actor, at, kind, payload } = event;
    if (kind === "project-task.proposed") {
      taskApps.set(payload.id as string, typeof payload.app === "string" ? payload.app : legacyApp);
    }
    if (
      PROJECT_TASK_KINDS.has(kind)
        ? taskApps.get(payload.id as string) !== repository
        : payload.repository !== repository
    ) {
      continue;
    }
    const id = payload.id as string;
    const item = items.get(id) ?? { entries: [] as Entry[], id, repository, schema: 1 };
    const data = portable(
      kind,
      kind === "project-task.ready"
        ? { ...payload, revision: payload.revision ?? event.hash }
        : payload,
    );
    const role = actor.role ?? (typeof payload.owner === "string" ? payload.owner : null);
    // An item started or finished under both a former and the current app ID keeps the first.
    if (
      (kind === "work.started" || kind === "work.finished") &&
      item.entries.some((entry) => entry.kind === kind)
    ) {
      continue;
    }
    item.entries.push({ at, data, kind, role });
    items.set(id, item);
  }
  return items;
}

function terminal(e: Entry) {
  return ["project-task.closed", "project-task.landed", "work.finished"].includes(e.kind);
}

/**
 * Validate an app's journal. `roles` are the app's roles; the operator may also act. An invalid
 * item is `work-journal-invalid` with `ID: RULE` as its reason.
 */
export function validate(items: Journal, repository: string, roles: readonly string[]) {
  const actor = (role: string | null) =>
    role !== null && (roles.includes(role) || role === OPERATOR);
  const graph = new Map<string, string[]>();
  for (const [id, item] of items) {
    check(ITEM_ID.test(id) && item.id === id, id, "the file name and id differ");
    check(item.schema === 1 && item.repository === repository, id, `not an item of ${repository}`);
    check(Array.isArray(item.entries) && item.entries.length > 0, id, "no entries");
    let closed = false,
      started = false,
      blocked = false,
      ready = false,
      merged = false,
      approved = false;
    let owner: string | undefined, head: string | undefined, landed: string | undefined;
    let policy: unknown,
      reviewed = false,
      linked = false;
    let deps: string[] = [];
    const task = PROJECT_TASK_KINDS.has(item.entries[0]!.kind);
    if (!task) {
      checkRef({ id, repository });
    }
    for (const entry of item.entries) {
      const { at, data: p, kind, role } = entry;
      const rule = (text: string) => `${kind}: ${text}`;
      check(isShared(kind), id, rule("not a shared kind"));
      check(typeof role === "string" && ROLE.test(role), id, rule("role is not a role key"));
      check(new Date(at).toISOString() === at, id, rule("at is not a UTC timestamp"));
      check(!closed, id, rule("follows the close"));
      check(
        canonicalJson(entry) === canonicalJson({ at, data: portable(kind, p), kind, role }),
        id,
        rule("has fields that are not shared"),
      );
      check(PROJECT_TASK_KINDS.has(kind) === task, id, rule("mixes proposal and work entries"));
      if (task) {
        check(actor(role), id, rule(`role ${role} is not a role of ${repository}`));
        check(roles.includes(p.owner as string), id, rule(`owner is not a role of ${repository}`));
        if (!owner) {
          check(kind === "project-task.proposed", id, rule("precedes the proposal"));
        } else {
          check(p.owner === owner, id, rule("changes the owner"));
          check(kind !== "project-task.proposed", id, rule("repeats the proposal"));
        }
        owner = p.owner as string;
        if (
          p.approval !== undefined ||
          [
            "project-task.approved",
            "project-task.review-approved",
            "project-task.dependency-replaced",
          ].includes(kind)
        ) {
          const approval = p.approval as JsonObject;
          check(
            approval.kind === "user-message" || approval.kind === "user-decision",
            id,
            rule("approval is not the user's"),
          );
          safe(approval.ref, id, "approval ref");
        }
      }
      switch (kind) {
        case "project-task.proposed":
          check(
            p.aiReview === undefined || p.aiReview === "required" || p.aiReview === "off",
            id,
            rule("aiReview is not required or off"),
          );
          safe(p.title, id, "title");
          safe(p.scope, id, "scope");
          break;
        case "project-task.approved":
          check(!approved && !started, id, rule("after approval or start"));
          approved = true;
          break;
        case "project-task.dependency-replaced":
          check(
            !started && deps.includes(p.dependency as string),
            id,
            rule("after start or of no dependency"),
          );
          break;
        case "project-task.closed":
          check(
            !merged &&
              (p.state === "cancelled"
                ? approved || started
                : p.state === "declined" && !approved && !started),
            id,
            rule("does not follow the proposal's state"),
          );
          safe(p.reason, id, "reason");
          break;
        case "work.started": {
          check(p.owner === role || role === OPERATOR, id, rule("not by its owner"));
          if (p.parent != null) {
            const parent = checkRef(p.parent as unknown as { id: string; repository: string });
            if (parent.repository === repository) {
              deps = [parent.id];
            }
          }
          check(!started, id, rule("repeats the start"));
          started = true;
          break;
        }
        case "project-task.started":
          check(!started, id, rule("repeats the start"));
          started = true;
          break;
        case "work.blocked":
          check(
            p.blockOwner == null || ROLE.test(p.blockOwner as string),
            id,
            rule("blockOwner is not a role key"),
          );
          blocked = true;
          break;
        case "work.unblocked":
          check(blocked, id, rule("without a block"));
          blocked = false;
          break;
        case "work.ready":
          check(started && !ready && !blocked, id, rule("not started, blocked or repeated"));
          ready = true;
          break;
        case "work.finished":
          check(p.owner === role || role === OPERATOR, id, rule("not by its owner"));
          check(
            p.status === undefined || FINISH_STATUSES.includes(p.status as never),
            id,
            rule("status is not a finish status"),
          );
          check(
            p.sha === undefined ||
              (p.status === undefined && typeof p.sha === "string" && SHA.test(p.sha)),
            id,
            rule("sha is not the commit of a done finish"),
          );
          check(
            p.successors === undefined ||
              (Array.isArray(p.successors) && p.successors.every((s) => ITEM_ID.test(s as string))),
            id,
            rule("successors are not item IDs"),
          );
          break;
        case "project-task.ready": {
          const c = p.candidate as JsonObject;
          check(
            started &&
              SHA256_HEX.test(p.revision as string) &&
              ["off", "chat", "pr"].includes(c.review as string),
            id,
            rule("not started, or its revision or review is invalid"),
          );
          for (const name of ["baseSha", "headSha", "policySha"]) {
            check(GIT_OBJECT_ID.test(c[name] as string), id, rule(`${name} is not a commit`));
          }
          safe(c.summary, id, "candidate summary");
          safe(c.branch, id, "candidate branch");
          safe(c.evidence, id, "candidate evidence");
          head = c.headSha as string;
          merged = false;
          policy = c.review;
          reviewed = false;
          linked = false;
          break;
        }
        case "project-task.review-linked":
          safe(p.url, id, "review url");
          check(
            !linked &&
              policy === "pr" &&
              Number.isSafeInteger(p.number) &&
              Number(p.number) > 0 &&
              head === p.headSha,
            id,
            rule("does not link the candidate's pull request"),
          );
          linked = true;
          break;
        case "project-task.review-approved":
          check(
            !reviewed && policy !== "off" && head !== undefined && head === p.headSha,
            id,
            rule("does not approve the candidate"),
          );
          reviewed = true;
          break;
        case "project-task.merged":
          check(
            head !== undefined &&
              head === p.headSha &&
              (policy !== "pr" || linked) &&
              typeof p.landedSha === "string" &&
              GIT_OBJECT_ID.test(p.landedSha),
            id,
            rule("does not merge the candidate"),
          );
          landed = p.landedSha;
          head = p.headSha as string;
          merged = true;
          break;
        case "project-task.landed":
          check(
            merged && landed === p.landedSha && head === p.headSha,
            id,
            rule("before the merge"),
          );
          safe(p.evidence, id, "landing evidence");
          break;
      }
      if (kind === "project-task.proposed" || kind === "project-task.dependency-replaced") {
        check(
          Array.isArray(p.dependsOn) &&
            p.dependsOn.every(
              (d) =>
                typeof d === "string" &&
                ((QUALIFIED_TASK.test(d) && !d.startsWith(`${repository}:`)) ||
                  (ITEM_ID.test(d) && items.has(d))),
            ),
          id,
          rule("dependsOn names an unknown item"),
        );
        deps = p.dependsOn as string[];
      }
      closed ||= terminal(entry);
    }
    graph.set(id, deps);
  }
  const visiting = new Set<string>();
  function visit(id: string) {
    if (visiting.has(id)) {
      throw new ReasonedStoreError("work-dependency-cycle", id);
    }
    if (!graph.has(id)) {
      return;
    }
    visiting.add(id);
    for (const dep of graph.get(id)!) {
      visit(dep);
    }
    visiting.delete(id);
    graph.delete(id);
  }
  for (const id of graph.keys()) {
    visit(id);
  }
}

/** A journal read from the branch, with its recorded names read under current ones. */
export function renameJournal(renames: Renames, items: Journal): Journal {
  const renamed: Journal = new Map();
  for (const [id, item] of items) {
    renamed.set(id, {
      ...item,
      entries: item.entries.map((entry) => ({
        ...entry,
        data: renamePayload(renames, entry.kind, entry.data),
        role: entry.role === null ? null : renames.role(entry.role),
      })),
      repository: renames.app(item.repository),
    });
  }
  return renamed;
}

/** The store key of a shared entry: one per item for its start, close and proposal steps. */
export function entryKey({ id, repository }: Item, entry: Entry): string {
  const { kind } = entry;
  const base = PROJECT_TASK_KINDS.has(kind) ? `${kind}:${id}` : `${kind}:${repository}:${id}`;
  return [
    "project-task.proposed",
    "project-task.started",
    "project-task.approved",
    "project-task.closed",
    "work.started",
    "work.finished",
  ].includes(kind)
    ? base
    : `${base}:shared:${digest(entry)}`;
}

/** Import `entries` of `item` into the store; an entry the store already holds is a conflict. */
export function appendEntries(store: Store, item: Item, entries: Entry[]) {
  const { id, repository } = item;
  for (const entry of entries) {
    const { at, data, kind, role } = entry;
    const task = PROJECT_TASK_KINDS.has(kind);
    const key = entryKey(item, entry);
    const payload = task
      ? { ...data, id, ...(kind === "project-task.proposed" ? { app: repository } : {}) }
      : {
          ...data,
          id,
          repository,
          ...(kind === "work.blocked" ? { reason: "Blocked in shared journal" } : {}),
        };
    if (store.append({ actor: { nativeId: null, role }, at, key, kind, payload }).duplicate) {
      throw new ReasonedStoreError("work-journal-conflict", id);
    }
  }
}
