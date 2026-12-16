// Verify a detached copy only. Never use Git, a state pointer or a configured app path here.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { type RoleRoute, validateRoleRoute } from "../adapters/shared/route.ts";
import {
  CONFIG_FILE,
  type Layout,
  LEGACY_STATE_DIR,
  loadLayout,
  roleKeys,
} from "../core/configuration/layout.ts";
import { STANDALONE_CONFIG_FILE, STANDALONE_STATE_DIR } from "../core/configuration/standalone.ts";
import { isRecord } from "../core/encoding/pyjson.ts";
import { checkObject, ID_PATTERN, Issues } from "../core/validate.ts";
import { resolveConversation, resolveHarness } from "../registry/resolve.ts";
import { readRegistry } from "../registry/store.ts";
import { READ_ONLY_CLOCK, Store } from "./db.ts";
import { sha256 } from "./eventCodec.ts";
import { restoredAuthority } from "./files/authority.ts";
import {
  activeSelection,
  assertCurrentJournal,
  digest,
  generation,
  journalFor,
  readRegular,
  sameSelection,
  tailPath,
} from "./files/compaction/generationSource.ts";
import { openFileJournal, readFileJournalReservation } from "./files/journal.ts";
import { fileRecords, reservedRoutingRole } from "./files/records.ts";
import type { PinnedEvidence } from "./roleEvidence.ts";
import { identityLookup, type RestoredRoleIdentity } from "./roleIdentity.ts";
import { mappingArtifact, mappingAudit, type MappingRequest } from "./roleMapping.ts";
import { roleReferences } from "./roleReferences.ts";
import { inspectTransfer } from "./transferSupersession.ts";
import { ensure, StoreError } from "./types.ts";

/** Schema 2 exists only in a pinned, detached restore proof. */
function detachedLegacyRoute(
  layout: Layout,
  raw: Record<string, unknown>,
  source: string,
): RoleRoute {
  const { host, state, targets } = validateRoleRoute(
    layout.config,
    { ...raw, recipient: source, schema: 3 },
    layout.mode,
  );
  return { host, schema: 2, state, targets };
}

export interface RestoreInput {
  readonly inspectTransfer?: string;
  readonly reports?: PinnedEvidence;
  readonly supersession?: PinnedEvidence;
  readonly carryForward?: PinnedEvidence;
  readonly mapping?: MappingRequest;
  readonly directory: string;
  readonly evidence: string;
  readonly expected: string;
}

// Detached restore proofs reconstruct the retired coordinator routing.
const LEGACY_COORDINATOR = "game-coordinator";

function file(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat !== undefined) {
    ensure(stat.isFile() && stat.nlink === 1, "restore-file-invalid");
  }
  return stat !== undefined;
}

function directory(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  ensure(!stat || stat.isDirectory(), "restore-directory-invalid");
}

function evidence({ directory, evidence, expected }: RestoreInput) {
  const path = relative(directory, evidence);
  ensure(
    path.startsWith("../") && realpathSync(evidence) === evidence && file(evidence),
    "evidence-location",
  );
  const bytes = readFileSync(evidence);
  ensure(sha256(bytes) === expected, "evidence-digest");
  const value: unknown = JSON.parse(bytes.toString("utf8"));
  ensure(
    isRecord(value) && value.kind === "role-rename-restore" && value.schema === 1,
    "evidence-schema",
  );
  return value;
}

function restoreInputs(
  input: RestoreInput,
  source: string,
  target: string,
  approved: Record<string, unknown>,
) {
  const { directory: root } = input;
  ensure(realpathSync(root) === root && lstatSync(root).isDirectory(), "restore-directory-invalid");
  for (const name of [LEGACY_STATE_DIR, STANDALONE_STATE_DIR]) {
    directory(join(root, name));
  }
  const canonical = file(join(root, STANDALONE_CONFIG_FILE));
  ensure(canonical !== file(join(root, CONFIG_FILE)), "restore-config-ambiguous");
  const layout = loadLayout(root);
  ensure(layout.mode !== "standalone", "restore-layout-unsupported");
  const authority = restoredAuthority(layout);
  ensure(file(layout.registryFile), "restore-registry-missing");
  const registry = readRegistry(layout);
  const role = registry.roles[source];
  ensure(
    Object.hasOwn(registry.roles, source) &&
      layout.config.sharedRoles.includes(source) &&
      role?.ownership === "active" &&
      (role.phase === undefined || role.phase === "active"),
    "restore-source-unavailable",
  );
  const harness = resolveHarness(registry, source);
  const nativeId = resolveConversation(registry, source);
  ensure(
    nativeId !== null &&
      Object.keys(registry.roles).filter(
        (key) =>
          resolveHarness(registry, key) === harness &&
          resolveConversation(registry, key) === nativeId,
      ).length === 1,
    "restore-source-ambiguous",
  );

  directory(layout.handoffsDir);
  const raw = readRegular(layout.routeFile);
  const legacy =
    isRecord(raw) &&
    raw.schema === 2 &&
    Object.keys(raw).sort().join(",") === "host,schema,state,targets";
  const route =
    raw === undefined
      ? null
      : legacy
        ? detachedLegacyRoute(layout, raw, source)
        : validateRoleRoute(layout.config, raw, layout.mode);
  ensure(
    !roleKeys(layout.config).includes(target) &&
      !Object.hasOwn(registry.roles, target) &&
      !lstatSync(join(layout.handoffsDir, target), { throwIfNoEntry: false }) &&
      !(route?.schema === 3 && route.recipient === target) &&
      !route?.targets.includes(target),
    "restore-target-occupied",
  );
  const selection = activeSelection(authority.path);
  ensure(selection !== undefined, "restore-checkpoint-required");
  const { head, ...expected } = approved;
  const metadata = {
    authorityDigest: digest(authority.receipt),
    configDigest: digest(readRegular(layout.configFile)),
    kind: "role-rename-restore",
    publicRole: target,
    registryDigest: digest(registry),
    registryRevision: registry.revision,
    routeDigest: digest(raw ?? null),
    schema: 1,
    selection,
    storedRole: source,
    targetAbsent: true,
  };
  ensure(isDeepStrictEqual(expected, metadata), "restore-evidence-mismatch");

  const path = tailPath(authority.path, selection);
  directory(path);
  assertCurrentJournal(path);
  ensure(!readFileJournalReservation(path), "restore-reservation");
  for (const generationPath of [authority.path, path]) {
    const roles = join(generationPath, "roles");
    directory(roles);
    ensure(!lstatSync(join(roles, target), { throwIfNoEntry: false }), "restore-target-occupied");
  }
  return { authority, harness, head, layout, metadata, registry, route, selection };
}

function inspect(input: RestoreInput, source: string, target: string, final: boolean) {
  const { mapping } = input;
  const inputs = restoreInputs(input, source, target, evidence(input));
  const { authority, harness, head, layout, metadata, registry, route, selection } = inputs;
  const previous = generation(authority.path, selection);
  ensure(previous !== undefined && previous.checkpoint.schema === 4, "restore-reset-required");
  const { baseline, path } = journalFor(authority.path, previous);
  const journal = openFileJournal(path, baseline, "inspect");
  const store = Store.openFileProjection(READ_ONLY_CLOCK, path, {
    checkpoint: { receipt: selection, value: previous.checkpoint },
    journal,
    records: () => [],
  });
  try {
    const origin = authority.receipt.head;
    ensure(
      origin.seq === 0 || store.eventAt(origin.seq)?.hash === origin.hash,
      "restore-origin-mismatch",
    );
    const verified = store.verify().head;
    ensure(isDeepStrictEqual(verified, head), "restore-head-mismatch");
    ensure(Object.keys(roleReferences(store, target)).length === 0, "restore-target-history");
    const reminders = fileRecords(
      store.events({ kinds: ["reminder.claimed", "reminder.settled"] }),
      { registeredRoles: new Set([LEGACY_COORDINATOR]) },
    );
    const quarantined = reminders.filter(({ path }) =>
      path.startsWith("legacy/quarantine/"),
    ).length;
    assertCurrentJournal(path);
    ensure(sameSelection(selection, activeSelection(authority.path)), "restore-selection-changed");
    const surviving = {
      ...metadata,
      harness,
      head: verified,
      reduced: store.compactedEventSequences().size,
      reminders: { coordinator: reminders.length - quarantined, quarantined },
      reset: store.generationResetHead(),
      sourceReferences: roleReferences(store, source),
    };
    if (final) {
      // Recheck the pinned checkpoint and its predecessor fence even if the selector is unchanged.
      generation(authority.path, selection);
      // A projection can still verify its cached head after files change during replay.
      const last = journal.events().at(-1) ?? previous.checkpoint.head;
      ensure(last.seq === verified.seq && last.hash === verified.hash, "restore-head-mismatch");
      ensure(
        isDeepStrictEqual(inputs, restoreInputs(input, source, target, evidence(input))),
        "restore-changed",
      );
    }
    const audit =
      mapping &&
      mappingAudit(
        layout,
        registry,
        store,
        route,
        authority.receipt.root,
        mapping,
        input.expected,
        input.reports,
        input,
        source,
        target,
      );
    const transfer =
      input.inspectTransfer &&
      inspectTransfer(layout, registry, store, input.expected, source, input.inspectTransfer);
    return { audit, layout, registry, surviving, transfer };
  } finally {
    store.close();
  }
}

function replay(input: RestoreInput, source: string, target: string) {
  ensure(
    ID_PATTERN.test(source) && ID_PATTERN.test(target) && source !== target,
    "restore-shared-roles-only",
  );
  ensure(target !== LEGACY_COORDINATOR && !reservedRoutingRole(target), "restore-target-reserved");
  const first = inspect(input, source, target, false);
  const confirm = () => {
    const fresh = inspect(input, source, target, true);
    ensure(isDeepStrictEqual(first, fresh), "restore-changed");
  };
  if (input.mapping && first.audit) {
    const mapping = mappingArtifact(
      input.mapping,
      input.expected,
      first.surviving,
      first.audit,
      confirm,
    );
    return { ...first, mapping };
  }
  confirm();
  return { ...first, mapping: undefined };
}

export interface RoleIdentityRecovery {
  readonly schema: 1;
  readonly consumer: "restored-audit";
  readonly directory: string;
  readonly evidence: string;
  readonly evidenceSha256: string;
  readonly reports?: PinnedEvidence;
  readonly supersession?: PinnedEvidence;
  readonly carryForward?: PinnedEvidence;
  readonly planDirectory: string;
  readonly mappingSha256: string;
  readonly storedRole: string;
  readonly publicRole: string;
}

/** Internal verified inputs. The registry and journal proof never enter the CLI output. */
export function checkedRolePlan(input: RoleIdentityRecovery) {
  const issues = new Issues();
  checkObject(
    issues,
    "",
    {
      optional: ["reports", "supersession", "carryForward"],
      required: [
        "schema",
        "consumer",
        "directory",
        "evidence",
        "evidenceSha256",
        "planDirectory",
        "mappingSha256",
        "storedRole",
        "publicRole",
      ],
    },
    input,
  );
  if (input.reports !== undefined) {
    checkObject(issues, "/reports", { required: ["file", "expected"] }, input.reports);
  }
  if (input.supersession !== undefined) {
    checkObject(issues, "/supersession", { required: ["file", "expected"] }, input.supersession);
  }
  if (input.carryForward !== undefined) {
    checkObject(issues, "/carryForward", { required: ["file", "expected"] }, input.carryForward);
  }
  issues.throwIfAny("role identity recovery");
  ensure(input.schema === 1 && input.consumer === "restored-audit", "mapping-consumer");
  const mapping = {
    directory: input.planDirectory,
    expected: input.mappingSha256,
    mode: "check",
  } as const;
  const { publicRole, storedRole } = input;
  const {
    layout,
    mapping: checked,
    registry,
    surviving,
  } = replay({ ...input, expected: input.evidenceSha256, mapping }, storedRole, publicRole);
  ensure(checked, "mapping-missing");
  return {
    audit: checked.audit,
    layout,
    mappingSha256: checked.mappingSha256,
    registry,
    surviving,
  };
}

/** Recover an audit-only view by checking the entire pinned plan against two fresh replays. */
export function recoverRoleIdentity(input: RoleIdentityRecovery): RestoredRoleIdentity {
  const { layout, mappingSha256, registry } = checkedRolePlan(input);
  const { publicRole, storedRole } = input;
  return Object.freeze({
    canApply: false as const,
    consumer: "restored-audit" as const,
    mappingSha256,
    registryRevision: registry.revision,
    schema: 1 as const,
    ...identityLookup(layout, registry, storedRole, publicRole),
  });
}

export function verifyRestoredRole(input: RestoreInput, source: string, target: string) {
  const base = {
    apply: false,
    canApply: false,
    incomplete: true,
    mode: "verify-restored",
    schema: 1,
    unchecked: [
      ...(input.carryForward
        ? ["historical-transfer-acceptance", "historical-transfer-clearance"]
        : []),
      "retired-history",
      "archives",
      "historical-companions",
      "opaque-references",
      "external-routes",
      "work-files",
      "transport",
      "activation",
    ],
  };
  try {
    const { mapping, surviving, transfer } = replay(input, source, target);
    return {
      ...base,
      evidenceSha256: input.expected,
      ...(mapping ? { mapping } : {}),
      ...(transfer ? { transfer } : {}),
      surviving,
      verified: true,
    };
  } catch (error) {
    return {
      ...base,
      blocker: error instanceof StoreError ? error.code : "restore-unavailable",
      verified: false,
    };
  }
}
