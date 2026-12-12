// Verify a detached copy only. Never use Git, a state pointer or a configured app path here.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { validateRoleRoute } from "../adapters/shared/route.ts";
import {
  CONFIG_FILE,
  LEGACY_STATE_DIR,
  loadLayout,
  roleKeys,
} from "../core/configuration/layout.ts";
import { STANDALONE_CONFIG_FILE, STANDALONE_STATE_DIR } from "../core/configuration/standalone.ts";
import { isRecord } from "../core/encoding/pyjson.ts";
import { ID_PATTERN } from "../core/validate.ts";
import { resolveConversation, resolveHarness } from "../registry/resolve.ts";
import { readRegistry } from "../registry/store.ts";
import { READ_ONLY_CLOCK, Store } from "../store/db.ts";
import { sha256 } from "../store/eventCodec.ts";
import { restoredAuthority } from "../store/files/authority.ts";
import {
  activeSelection,
  assertCurrentJournal,
  digest,
  generation,
  journalFor,
  readRegular,
  sameSelection,
} from "../store/files/compaction/generationSource.ts";
import { openFileJournal, readFileJournalReservation } from "../store/files/journal.ts";
import { fileRecords } from "../store/files/records.ts";
import { roleReferences } from "../store/roleReferences.ts";
import { ensure, StoreError } from "../store/types.ts";
import { mappingArtifact, mappingAudit, type MappingRequest } from "./roleMapping.ts";

export interface RestoreInput {
  readonly mapping?: MappingRequest;
  readonly directory: string;
  readonly evidence: string;
  readonly expected: string;
}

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

function inspect(
  root: string,
  source: string,
  target: string,
  approved: Record<string, unknown>,
  mapping?: MappingRequest,
) {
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
  const route = raw === undefined ? null : validateRoleRoute(layout.config, raw, layout.mode);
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

  const previous = generation(authority.path, selection);
  ensure(previous !== undefined && previous.checkpoint.schema === 4, "restore-reset-required");
  const { baseline, path } = journalFor(authority.path, previous);
  directory(path);
  assertCurrentJournal(path);
  ensure(!readFileJournalReservation(path), "restore-reservation");
  for (const generationPath of [authority.path, path]) {
    const roles = join(generationPath, "roles");
    directory(roles);
    ensure(!lstatSync(join(roles, target), { throwIfNoEntry: false }), "restore-target-occupied");
  }
  const store = Store.openFileProjection(READ_ONLY_CLOCK, path, {
    checkpoint: { receipt: selection, value: previous.checkpoint },
    journal: openFileJournal(path, baseline, "inspect"),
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
    const audit =
      mapping &&
      mappingAudit(layout, registry, store, route, authority.receipt.root, mapping, source, target);
    return { audit, surviving };
  } finally {
    store.close();
  }
}

export function verifyRestoredRole(input: RestoreInput, source: string, target: string) {
  const base = {
    apply: false,
    canApply: false,
    incomplete: true,
    mode: "verify-restored",
    schema: 1,
    unchecked: [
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
    ensure(ID_PATTERN.test(source) && ID_PATTERN.test(target), "restore-shared-roles-only");
    const approved = evidence(input);
    const first = inspect(input.directory, source, target, approved, input.mapping);
    const fresh = inspect(input.directory, source, target, evidence(input), input.mapping);
    ensure(isDeepStrictEqual(first, fresh), "restore-changed");
    const { audit, surviving } = fresh;
    const mapping =
      audit && input.mapping && mappingArtifact(input.mapping, input.expected, surviving, audit);
    return {
      ...base,
      evidenceSha256: input.expected,
      ...(mapping ? { mapping } : {}),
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
