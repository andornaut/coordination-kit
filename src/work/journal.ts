// Portable item history. Only these fields cross the repository boundary. Local events keep
// their original identity, private references, ordering, and links to operational records.
import { OPERATOR } from "../core/address.ts";
import type { Store } from "../store/db.ts";
import { canonicalJson, sha256 } from "../store/eventCodec.ts";
import { PROJECT_TASK_KINDS, QUALIFIED_TASK } from "../store/projects/tasks.ts";
import { renamePayload, type Renames } from "../store/renames.ts";
import { ensure, type JsonObject, ReasonedStoreError, ROLE } from "../store/types.ts";
import {
  checkRef,
  evidenceKey,
  FINISH_STATUSES,
  SHA,
  WORK_STAGES,
  type WorkStage,
  workText,
} from "../store/work-records/work.ts";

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
  receipt?: string;
}
export type Journal = Map<string, Item>;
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
  "work.evidence": ["stage", "sha"],
  "work.finished": ["owner", "status", "successors"],
  "work.ready": [],
  "work.started": ["owner", "parent"],
  "work.unblocked": [],
};
export const validId = /^[a-z0-9][a-z0-9-]{0,63}$/;
const invalid = "work-journal-invalid";
const digest = (value: unknown) => sha256(canonicalJson(value));
const localPath = /\bfile:\/|(?:^|[\s:(])\/(?:home|Users|tmp|run|var|root)\//;
function safe(value: unknown): asserts value is string {
  ensure(typeof value === "string" && !localPath.test(value), invalid);
  workText(value, invalid);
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
  ensure(Object.hasOwn(fields, kind), invalid);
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
 * records; one proposed before Coordination Kit 20 belongs to `legacyTaskApp`, the store's only
 * app, if any.
 */
export function localItems(
  store: Store,
  repository: string,
  options: { readonly legacyTaskApp: string | null },
): Journal {
  const items: Journal = new Map();
  const taskApps = new Map<string, string | null>();
  for (const event of store.events({ kinds: Object.keys(fields) })) {
    const { actor, at, kind, payload } = event;
    if (kind === "project-task.proposed") {
      taskApps.set(
        payload.id as string,
        typeof payload.app === "string" ? payload.app : options.legacyTaskApp,
      );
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
    if (kind === "work.evidence") {
      if (data.stage === "merged") {
        const lastMerge = item.entries.findLast(
          (entry) => entry.kind === kind && entry.data.stage === "merged",
        );
        if (lastMerge?.data.sha === data.sha) {
          continue;
        }
      } else if (
        item.entries.some(
          (entry) => entry.kind === kind && canonicalJson(entry.data) === canonicalJson(data),
        )
      ) {
        continue;
      }
    }
    item.entries.push({ at, data, kind, role });
    if (terminal({ at, data, kind, role }) && typeof payload.sharedReceipt === "string") {
      items.set(id, { ...compact(item), receipt: payload.sharedReceipt });
      continue;
    }
    items.set(id, item);
  }
  return items;
}

export function terminal(e: Entry) {
  return ["project-task.closed", "project-task.landed", "work.finished"].includes(e.kind);
}

export function retained(e: Entry) {
  return (
    terminal(e) ||
    [
      "work.evidence",
      "work.started",
      "project-task.proposed",
      "project-task.approved",
      "project-task.dependency-replaced",
      "project-task.merged",
    ].includes(e.kind)
  );
}
// Retain the dependency outcome, exact approval and landing, including post-finish proof.
// The receipt binds all omitted transitions. The original journal stays available locally.
export function compact(item: Item): Item {
  if (item.receipt || !item.entries.some(terminal)) {
    return item;
  }
  const entries = item.entries.filter(retained);
  return {
    ...item,
    entries,
    receipt: digest(item.entries.filter((e) => e.kind !== "work.evidence")),
  };
}

/** Validate an app's journal. `roles` are the app's roles; the operator may also act. */
export function validate(items: Journal, repository: string, roles: readonly string[]) {
  const actor = (role: string | null) =>
    role !== null && (roles.includes(role) || role === OPERATOR);
  const graph = new Map<string, string[]>();
  for (const [id, item] of items) {
    ensure(
      validId.test(id) &&
        item.schema === 1 &&
        item.repository === repository &&
        item.id === id &&
        Array.isArray(item.entries) &&
        item.entries.length > 0,
      invalid,
    );
    ensure(
      !item.receipt || (/^[a-f0-9]{64}$/.test(item.receipt) && item.entries.some(terminal)),
      invalid,
    );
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
      ensure(
        (typeof role === "string" ? ROLE.test(role) : role === null && kind === "work.evidence") &&
          new Date(at).toISOString() === at &&
          (!closed || kind === "work.evidence"),
        invalid,
      );
      ensure(
        canonicalJson(entry) === canonicalJson({ at, data: portable(kind, p), kind, role }) &&
          PROJECT_TASK_KINDS.has(kind) === task,
        invalid,
      );
      if (task) {
        ensure(actor(role) && roles.includes(p.owner as string), invalid);
        if (!owner) {
          ensure(kind === "project-task.proposed", invalid);
        } else {
          ensure(p.owner === owner && kind !== "project-task.proposed", invalid);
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
          ensure(approval.kind === "user-message" || approval.kind === "user-decision", invalid);
          safe(approval.ref);
        }
      }
      switch (kind) {
        case "project-task.proposed":
          ensure(
            p.aiReview === undefined || p.aiReview === "required" || p.aiReview === "off",
            invalid,
          );
          safe(p.title);
          safe(p.scope);
          break;
        case "project-task.approved":
          ensure(!approved && !started, invalid);
          approved = true;
          break;
        case "project-task.dependency-replaced":
          ensure(!started && deps.includes(p.dependency as string), invalid);
          break;
        case "project-task.closed":
          ensure(
            !merged &&
              (p.state === "cancelled"
                ? approved || started || item.receipt
                : p.state === "declined" && !approved && !started),
            invalid,
          );
          safe(p.reason);
          break;
        case "work.started": {
          ensure(p.owner === role || role === OPERATOR, invalid);
          if (p.parent != null) {
            const parent = checkRef(p.parent as unknown as { id: string; repository: string });
            if (parent.repository === repository) {
              deps = [parent.id];
            }
          }
          ensure(!started, invalid);
          started = true;
          break;
        }
        case "project-task.started":
          ensure(!started, invalid);
          started = true;
          break;
        case "work.blocked":
          ensure(p.blockOwner == null || ROLE.test(p.blockOwner as string), invalid);
          blocked = true;
          break;
        case "work.unblocked":
          ensure(blocked, invalid);
          blocked = false;
          break;
        case "work.ready":
          ensure(started && !ready && !blocked, invalid);
          ready = true;
          break;
        case "work.finished":
          ensure(
            (p.owner === role || role === OPERATOR) &&
              (p.status === undefined || FINISH_STATUSES.includes(p.status as never)),
            invalid,
          );
          if (p.successors !== undefined) {
            ensure(
              Array.isArray(p.successors) && p.successors.every((s) => validId.test(s as string)),
              invalid,
            );
          }
          break;
        case "work.evidence":
          ensure(
            WORK_STAGES.includes(p.stage as never) && typeof p.sha === "string" && SHA.test(p.sha),
            invalid,
          );
          break;
        case "project-task.ready": {
          const c = p.candidate as JsonObject;
          ensure(
            started &&
              /^[a-f0-9]{64}$/.test(p.revision as string) &&
              ["off", "chat", "pr"].includes(c.review as string),
            invalid,
          );
          for (const name of ["baseSha", "headSha", "policySha"]) {
            ensure(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(c[name] as string), invalid);
          }
          safe(c.summary);
          safe(c.branch);
          safe(c.evidence);
          head = c.headSha as string;
          merged = false;
          policy = c.review;
          reviewed = false;
          linked = false;
          break;
        }
        case "project-task.review-linked":
          safe(p.url);
          ensure(
            !linked &&
              policy === "pr" &&
              Number.isSafeInteger(p.number) &&
              Number(p.number) > 0 &&
              head === p.headSha,
            invalid,
          );
          linked = true;
          break;
        case "project-task.review-approved":
          ensure(
            !reviewed && policy !== "off" && head !== undefined && head === p.headSha,
            invalid,
          );
          reviewed = true;
          break;
        case "project-task.merged":
          ensure(
            (item.receipt ||
              (head !== undefined &&
                head === p.headSha &&
                (policy !== "chat" || reviewed) &&
                (policy !== "pr" || linked))) &&
              typeof p.landedSha === "string" &&
              /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(p.landedSha),
            invalid,
          );
          landed = p.landedSha;
          head = p.headSha as string;
          merged = true;
          break;
        case "project-task.landed":
          ensure(merged && landed === p.landedSha && head === p.headSha, invalid);
          safe(p.evidence);
          break;
      }
      if (kind === "project-task.proposed" || kind === "project-task.dependency-replaced") {
        ensure(
          Array.isArray(p.dependsOn) &&
            p.dependsOn.every(
              (d) =>
                typeof d === "string" &&
                ((QUALIFIED_TASK.test(d) && !d.startsWith(`${repository}:`)) ||
                  (validId.test(d) && items.has(d))),
            ),
          invalid,
        );
        deps = p.dependsOn as string[];
      }
      closed ||= terminal(entry);
    }
    graph.set(id, deps);
  }
  const visiting = new Set<string>();
  function visit(id: string) {
    ensure(!visiting.has(id), "work-dependency-cycle");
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

export function conflict(id: string): never {
  throw new ReasonedStoreError("work-journal-conflict", id);
}

export function appendEntries(store: Store, item: Item, entries: Entry[]) {
  const { id, repository } = item;
  for (const entry of entries) {
    const { at, data, kind, role } = entry;
    const task = PROJECT_TASK_KINDS.has(kind);
    const base = task ? `${kind}:${id}` : `${kind}:${repository}:${id}`;
    const key =
      kind === "work.evidence" && data.stage !== "merged"
        ? evidenceKey({
            ref: { id, repository },
            sha: data.sha as string,
            stage: data.stage as WorkStage,
          })
        : [
              "project-task.proposed",
              "project-task.started",
              "project-task.approved",
              "project-task.closed",
              "work.started",
              "work.finished",
            ].includes(kind)
          ? base
          : `${base}:shared:${digest(entry)}`;
    const body = task
      ? { ...data, id, ...(kind === "project-task.proposed" ? { app: repository } : {}) }
      : {
          ...data,
          id,
          repository,
          ...(kind === "work.blocked" ? { reason: "Blocked in shared journal" } : {}),
        };
    const payload = {
      ...body,
      ...(terminal(entry) && item.receipt ? { sharedReceipt: item.receipt } : {}),
      ...(kind === "work.evidence" && role === null ? { source: "approval-ledger" } : {}),
    };
    if (store.append({ actor: { nativeId: null, role }, at, key, kind, payload }).duplicate) {
      conflict(id);
    }
  }
}
