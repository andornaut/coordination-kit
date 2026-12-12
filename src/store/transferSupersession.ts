// A detached audit can supersede or explicitly retain one unresolved transfer. Neither changes the registry.
import { lstatSync } from "node:fs";
import { join, normalize } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { appRoleKeys, type Layout } from "../core/configuration/layout.ts";
import { isRecord } from "../core/encoding/pyjson.ts";
import { resolveConversation, resolveHarness } from "../registry/resolve.ts";
import type { Registry, Transfer } from "../registry/schema.ts";
import type { Store } from "./db.ts";
import { listHolds } from "./decisions/questions.ts";
import { digest } from "./files/compaction/generationSource.ts";
import { handoffHoldId } from "./projections/handoffs.ts";
import { type PinnedEvidence, pinnedEvidence } from "./roleEvidence.ts";
import { openHandoffsFor } from "./sessions/handoffs.ts";
import { NATIVE_ID_VARIABLES, resolveCaller } from "./sessions/identity.ts";
import { ensure } from "./types.ts";

export function checkpointAbsent(layout: Layout, checkpoint: string) {
  let path = layout.root;
  for (const part of checkpoint.split("/")) {
    ensure(
      part !== "" && part !== ".." && part !== "." && !part.includes("\\"),
      "supersession-checkpoint-path",
    );
  }
  // Reject links in every existing ancestor. Never read checkpoint contents.
  for (const part of checkpoint.split("/")) {
    path = join(path, part);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) {
      return;
    }
    ensure(stat.isDirectory(), "supersession-checkpoint-present");
  }
  ensure(false, "supersession-checkpoint-present");
}

function unused(layout: Layout, registry: Registry, store: Store, prior: Transfer) {
  const { checkpoint, marker, roles } = prior;
  checkpointAbsent(layout, checkpoint);
  ensure(!store.index.get("handoffs", [marker]), "supersession-handoff-present");
  ensure(
    !registry.transfers.some(
      (entry) =>
        entry !== prior &&
        (entry.marker === marker ||
          normalize(entry.checkpoint) === checkpoint ||
          (entry.phase !== "active-confirmed" && entry.roles.some((role) => roles.includes(role)))),
    ),
    "supersession-conflict",
  );
  for (const record of [...Object.values(registry.roles), ...Object.values(registry.operations)]) {
    const activation = record.activation;
    ensure(
      !activation ||
        (activation.marker !== marker &&
          (!("checkpoint" in activation) ||
            !activation.checkpoint ||
            normalize(activation.checkpoint) !== checkpoint)),
      "supersession-consumer",
    );
  }
  ensure(
    !listHolds(store, { states: ["active"] }).some(
      (hold) =>
        hold.id === marker ||
        roles.some((role) => hold.id === handoffHoldId(marker, role)) ||
        (hold.scope.startsWith("app:") &&
          appRoleKeys(layout.config, hold.scope.slice(4)).some((role) => roles.includes(role))),
    ),
    "supersession-hold",
  );
}

export function roleAuthority(layout: Layout, registry: Registry, store: Store, role: string) {
  const record = registry.roles[role];
  ensure(
    Object.hasOwn(registry.roles, role) &&
      record?.ownership === "active" &&
      (record.phase === undefined || record.phase === "active"),
    "supersession-authority",
  );
  ensure(
    !listHolds(store, { role, states: ["active"] }, layout).some(
      (hold) => !hold.scope.startsWith("work:"),
    ),
    "supersession-hold",
  );
  ensure(!openHandoffsFor(store, role).length, "supersession-open-handoff");
  const harness = resolveHarness(registry, role);
  const id = resolveConversation(registry, role);
  ensure(
    id && resolveCaller(registry, { [NATIVE_ID_VARIABLES[harness]]: id }).role === role,
    "supersession-authority",
  );
  const row = store.index.get("sessions", [role]);
  const session = typeof row?.seq === "number" ? store.eventAt(row.seq) : undefined;
  ensure(
    session?.kind === "session.started" &&
      session.actor.role === role &&
      session.actor.nativeId === id &&
      session.actor.worker === undefined &&
      session.payload.role === role &&
      session.payload.harness === harness &&
      session.payload.nativeId === id &&
      Number.isFinite(Date.parse(session.at)),
    "supersession-session",
  );
  return {
    harness,
    role,
    roleDigest: digest(record),
    sessionAt: session.at,
    sessionHash: session.hash,
    sessionSeq: session.seq,
  };
}

export function inspectTransfer(
  layout: Layout,
  registry: Registry,
  store: Store,
  restoreSha256: string,
  source: string,
  marker: string,
) {
  const index = registry.transfers.findIndex((entry) => entry.marker === marker);
  const prior = registry.transfers[index];
  ensure(
    prior?.phase === "accepted" && prior.from !== prior.to && prior.roles.includes(source),
    "supersession-prior",
  );
  unused(layout, registry, store, prior);
  return {
    authorities: prior.roles.map((role) => roleAuthority(layout, registry, store, role)),
    checkpointAbsent: true,
    index,
    journalHandoffAbsent: true,
    marker,
    priorSha256: digest(prior),
    registryRevision: registry.revision,
    restoreSha256,
  };
}

export function qualifyTransferDisposition(
  layout: Layout,
  registry: Registry,
  store: Store,
  origin: string,
  restoreSha256: string,
  mode: "supersession" | "carry-forward",
  input: PinnedEvidence,
  reportsSha256: string | null,
  source: string,
) {
  const value = pinnedEvidence(layout.root, origin, mode, input);
  ensure(
    isRecord(value) && isRecord(value.evidence) && isRecord(value.evidence.prior),
    "supersession-schema",
  );
  const { decision, evidence } = value;
  ensure(
    typeof decision === "string" && /^q-[a-z0-9-]{1,125}$/.test(decision),
    "supersession-decision",
  );
  const question = store.index.get("questions", [decision]);
  ensure(
    !question ||
      (question.state === "answered" &&
        !store.index
          .rows("decisions")
          .some((row) => row.supersedes === question.decision && question.decision != null)),
    "supersession-decision",
  );
  const marker = value.evidence.prior.marker;
  ensure(typeof marker === "string", "supersession-prior");
  const { authorities, index, priorSha256 } = inspectTransfer(
    layout,
    registry,
    store,
    restoreSha256,
    source,
    marker,
  );
  const prior = registry.transfers[index]!;
  ensure(isDeepStrictEqual(prior, evidence.prior), "supersession-prior");
  const carry = mode === "carry-forward";
  const { acceptedAt } = evidence;
  if (!carry) {
    ensure(
      typeof acceptedAt === "string" &&
        Number.isFinite(Date.parse(acceptedAt)) &&
        new Date(acceptedAt).toISOString() === acceptedAt &&
        Date.parse(acceptedAt) <= Date.parse(registry.updatedAt),
      "supersession-acceptance",
    );
    ensure(
      authorities.every((entry) => Date.parse(entry.sessionAt) > Date.parse(acceptedAt)),
      "supersession-session",
    );
  }
  const expected = {
    ...(carry
      ? {
          currentConsumers: [],
          currentHolds: [],
          currentUnknowns: [],
          historicalClearance: "unknown",
        }
      : { externalConsumers: [], externalHolds: [], unknowns: [] }),
    acceptedAt: carry ? null : acceptedAt,
    authorities,
    checkpointAbsent: true,
    journalHandoffAbsent: true,
    prior,
    registryRevision: registry.revision,
    reportsSha256,
    restoreSha256,
  };
  const evidenceSha256 = digest(expected);
  ensure(
    isDeepStrictEqual(value, {
      action: carry ? "approve-unresolved-transfer-carry-forward" : "approve-transfer-supersession",
      decision,
      evidence: expected,
      evidenceSha256,
      schema: 1,
    }),
    "supersession-evidence",
  );
  return {
    approvalSha256: input.expected,
    authorityCount: authorities.length,
    decision,
    evidenceSha256,
    index,
    kind: carry ? "unresolved-accepted-transfer" : "accepted-transfer-supersession",
    ...(carry ? { acceptedAt: null, historicalClearance: "unknown", phase: "accepted" } : {}),
    marker: prior.marker,
    priorSha256,
    registryRevision: registry.revision,
    schema: 1,
  };
}
