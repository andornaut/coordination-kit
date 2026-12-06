import type { Handler } from "../../core/cli/io.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import { registry, type StoreServiceContext, withStore } from "../../store/context.ts";
import { Store } from "../../store/db.ts";
import { messageRow } from "../../store/messages/messages.ts";
import {
  isClosedProjectTask,
  type ProjectTask,
  readProjectTask,
} from "../../store/projects/tasks.ts";
import { resolveCaller } from "../../store/sessions/identity.ts";
import { ensure } from "../../store/types.ts";
import {
  type ArtifactSubject,
  closeArtifact,
  listArtifacts,
  trackArtifact,
} from "../../store/work-records/artifacts.ts";
import { checkRef, readWorkRecord } from "../../store/work-records/work.ts";
import { callerOf, required, text, Usage, type Values } from "../args.ts";
import { checkedTaskBackend, projectTaskBackend } from "../project/githubTasks.ts";
import { auditArtifactPaths } from "./artifactInventory.ts";
import { storeVerb } from "./context.ts";

const CALLER = { "native-id": { type: "string" } } as const;
export const ARTIFACT_TRACK_OPTIONS = {
  ...CALLER,
  expires: { type: "string" },
  operation: { type: "string" },
  path: { type: "string" },
  purpose: { type: "string" },
  task: { type: "string" },
  work: { type: "string" },
} as const;
export const ARTIFACT_CLOSE_OPTIONS = {
  ...CALLER,
  evidence: { type: "string" },
  path: { type: "string" },
  "tracked-seq": { type: "string" },
} as const;
export const ARTIFACT_LIST_OPTIONS = {
  owner: { type: "string" },
  under: { multiple: true, type: "string" },
} as const;

function owner(context: StoreServiceContext, values: Values) {
  const roles = registry(context);
  const actor = resolveCaller(roles, context.env, callerOf(values));
  const binding = roles.roles[actor.role];
  ensure(
    binding?.ownership === "active" &&
      binding.phase !== "held" &&
      binding.phase !== "source-held" &&
      actor.worker === undefined,
    "artifact-owner-inactive",
  );
  return actor;
}

function subjectFrom(values: Values): ArtifactSubject {
  const kinds = ["work", "task", "operation"] as const;
  const present = kinds.filter((kind) => text(values, kind) !== undefined);
  if (present.length !== 1) {
    throw new Usage();
  }
  const kind = present[0]!;
  return { kind, ref: required(values, kind) };
}

function checkWork(store: Store, role: string, ref: string): void {
  const [repository = "", id = "", extra] = ref.split(":");
  ensure(extra === undefined, "invalid-artifact-work-ref");
  const record = readWorkRecord(store, checkRef({ id, repository }));
  ensure(record?.startedAt != null && record.finishedAt === null, "artifact-work-not-live");
  ensure(record.owner === role, "artifact-work-owner-required");
}

function remoteTask(
  context: StoreServiceContext,
  local: Store,
  id: string,
): ProjectTask | null | undefined {
  const settings = context.layout.project;
  ensure(settings !== undefined, "standalone-project-required");
  const backend = checkedTaskBackend(projectTaskBackend(settings), local);
  return backend?.read(context.clock, (store) => readProjectTask(store.index, id));
}

function checkOperation(store: Store, role: string, ref: string): void {
  ensure(ref.startsWith("message:"), "unsupported-artifact-operation");
  const id = ref.slice("message:".length);
  ensure(isCanonicalUuid(id), "invalid-artifact-original");
  const original = messageRow(store, id);
  ensure(original !== undefined, "artifact-original-missing");
  ensure(
    original.from_role === role || original.to_role === role,
    "artifact-original-party-required",
  );
}

export const artifactTrack: Handler = storeVerb(
  "artifact track",
  ARTIFACT_TRACK_OPTIONS,
  (context, values) => {
    const actor = owner(context, values);
    const subject = subjectFrom(values);
    const path = required(values, "path");
    const purpose = required(values, "purpose");
    const expires = required(values, "expires");
    return withStore(context, (store) => {
      const hosted = subject.kind === "task" ? remoteTask(context, store, subject.ref) : undefined;
      return store.transaction(() => {
        if (subject.kind === "work") {
          checkWork(store, actor.role, subject.ref);
        } else if (subject.kind === "operation") {
          checkOperation(store, actor.role, subject.ref);
        } else {
          const task = hosted === undefined ? readProjectTask(store.index, subject.ref) : hosted;
          ensure(
            task !== null &&
              task.state !== "proposed" &&
              task.state !== "landed" &&
              !isClosedProjectTask(task.state),
            "artifact-task-not-live",
          );
          ensure(task.owner === actor.role, "artifact-task-owner-required");
        }
        return { ...trackArtifact(store, actor, { expires, path, purpose, subject }), schema: 1 };
      });
    });
  },
);

export const artifactClose: Handler = storeVerb(
  "artifact close",
  ARTIFACT_CLOSE_OPTIONS,
  (context, values) => {
    const actor = owner(context, values);
    const path = required(values, "path");
    const evidence = required(values, "evidence");
    const sequence = required(values, "tracked-seq");
    const trackedSeq = Number(sequence);
    if (!Number.isSafeInteger(trackedSeq) || trackedSeq < 1 || String(trackedSeq) !== sequence) {
      throw new Usage();
    }
    const store = Store.forLayout(context, context.layout, { createMissing: false });
    try {
      return { ...closeArtifact(store, actor, { evidence, path, trackedSeq }), schema: 1 };
    } finally {
      store.close();
    }
  },
);

export const artifactList: Handler = storeVerb(
  "artifact list",
  ARTIFACT_LIST_OPTIONS,
  (context, values) => {
    const role = text(values, "owner");
    const requested = values.under;
    const roots = Array.isArray(requested) ? requested : [];
    return withStore(
      context,
      (store) => {
        const all = listArtifacts(store);
        const artifacts = role === undefined ? all : all.filter((record) => record.owner === role);
        const audit = auditArtifactPaths(
          roots,
          all.filter((record) => record.closed === null),
        );
        const closed = new Map(
          all.filter((record) => record.closed !== null).map((record) => [record.path, record]),
        );
        return {
          artifacts,
          orphans: audit.orphans.filter((path) => !closed.has(path)),
          released: audit.orphans.flatMap((path) => {
            const receipt = closed.get(path);
            return receipt === undefined ? [] : [receipt];
          }),
          schema: 1,
          unavailable: audit.unavailable,
        };
      },
      { createMissing: false },
    );
  },
);
