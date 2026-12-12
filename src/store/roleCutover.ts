// Internal storage boundary. No default authority, CLI activation or automatic fallback.
import { lstatSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";

import { loadLayout } from "../core/configuration/layout.ts";
import { isRecord } from "../core/encoding/pyjson.ts";
import { fsyncDirectory, writeJsonDurable } from "../core/files/durable.ts";
import { withLock } from "../core/files/lock.ts";
import { systemGit } from "../core/git.ts";
import { isCanonicalUuid } from "../core/ids.ts";
import type { HarnessSelection } from "../registry/selection.ts";
import { legacyStorePath, READ_ONLY_CLOCK, Store, type StoreContext } from "./db.ts";
import { fileAuthority } from "./files/authority.ts";
import {
  activeSelection,
  digest,
  generation,
  journalFor,
  readRegular,
} from "./files/compaction/generationSource.ts";
import {
  assertFileJournalFence,
  fenceFileJournal,
  openFileJournal,
  readFileJournalFence,
  retiredFileJournalSnapshot,
} from "./files/journal.ts";
import { recordWriter } from "./files/runtime.ts";
import { type PinnedEvidence, pinnedEvidence } from "./roleEvidence.ts";
import { refersToRole } from "./roleReferences.ts";
import { checkedRolePlan, type RoleIdentityRecovery } from "./roleRestore.ts";
import { selectedRegistry } from "./selectedRegistry.ts";
import { checkpointAbsent, inspectTransfer, roleAuthority } from "./transferSupersession.ts";
import { ensure, type StoredEvent, StoreError } from "./types.ts";

export interface CutoverRequest {
  readonly schema: 1;
  readonly drain: PinnedEvidence;
  readonly lockFile: string;
  readonly root: string;
  readonly plan: RoleIdentityRecovery;
  readonly approval: PinnedEvidence;
}

// The owner must keep the lease across the entire call, including failures and recovery.
// Reacquire the same epoch after restart. A stored receipt alone cannot implement this port.
export interface CutoverLease {
  readonly openSha256?: string;
  current(): {
    readonly schema: 1;
    readonly epoch: string;
    readonly drainSha256: string;
    readonly phase: "drained" | "selected";
    readonly approvalSha256: string;
    readonly mappingSha256: string;
    readonly registryRevision: number;
    readonly authorityDigest: string;
    readonly registryDigest: string;
    readonly consumers: {
      readonly coordinationKit: string;
      readonly appCoordinator: string;
      readonly deliveryKit: string;
    };
    readonly unknowns: readonly string[];
  };
}

const LOCK = { readOnly: true, timeoutSeconds: 5 };
const MARKER = "role-successor.json";

function qualify(
  context: StoreContext,
  lease: CutoverLease,
  request: CutoverRequest,
  phase: "drained" | "selected",
) {
  const { approval, drain, lockFile, plan, root } = structuredClone(request);
  ensure(request.schema === 1, "cutover-schema");
  const { audit, mappingSha256, registry, surviving: proof } = checkedRolePlan(plan);
  ensure(
    audit.activationBlockers.every((item) =>
      [
        "registry-readers-unqualified",
        "writer-fence-unavailable",
        "app-consumers-unqualified",
      ].includes(item),
    ),
    "cutover-handoff-open",
  );
  ensure(Number.isSafeInteger(registry.revision + 1), "cutover-revision");
  const layout = loadLayout(root);
  ensure(realpathSync(root) === root && layout.mode !== "standalone", "cutover-root");
  const approvalValue = () => pinnedEvidence(plan.directory, root, "cutover", approval);
  const value = approvalValue();
  ensure(
    isRecord(value) &&
      isCanonicalUuid(value.id) &&
      typeof value.decision === "string" &&
      /^q-[a-z0-9-]{1,125}$/.test(value.decision) &&
      isRecord(value.consumers),
    "cutover-approval",
  );
  const { consumers, decision, id } = value;
  const disposition =
    "supersession" in audit
      ? audit.supersession
      : "unresolvedTransfer" in audit
        ? audit.unresolvedTransfer
        : undefined;
  ensure(decision !== disposition?.decision, "cutover-separate-approval");
  ensure(
    Object.keys(consumers).sort().join(",") === "appCoordinator,coordinationKit,deliveryKit" &&
      Object.values(consumers).every(
        (item) => typeof item === "string" && /^[a-f0-9]{64}$/.test(item) && !/^0+$/.test(item),
      ),
    "cutover-consumers",
  );
  const {
    authorityDigest,
    head,
    publicRole,
    registryDigest,
    registryRevision,
    selection,
    storedRole,
  } = proof;
  const binding = { authorityDigest, consumers, mappingSha256, registryDigest, registryRevision };
  const drainValue = () => pinnedEvidence(plan.directory, root, "drain", drain);
  const record = drainValue();
  ensure(
    isRecord(record) &&
      typeof record.admissionSha256 === "string" &&
      /^[a-f0-9]{64}$/.test(record.admissionSha256) &&
      !/^0+$/.test(record.admissionSha256) &&
      typeof record.evidenceSha256 === "string" &&
      /^[a-f0-9]{64}$/.test(record.evidenceSha256) &&
      !/^0+$/.test(record.evidenceSha256) &&
      equal(record, {
        ...binding,
        action: "hold-role-cutover",
        admission: "held",
        admissionSha256: record.admissionSha256,
        epoch: id,
        evidenceSha256: record.evidenceSha256,
        externalEffects: "drained",
        head,
        inFlight: 0,
        lockFile,
        nativeCustody: "drained",
        schema: 1,
        unknowns: [],
      }),
    "cutover-drain",
  );
  ensure(
    equal(value, {
      ...binding,
      action: "approve-role-cutover",
      decision,
      drainSha256: drain.expected,
      head,
      id,
      publicRole,
      schema: 1,
      selection,
      storedRole,
    }),
    "cutover-approval",
  );
  const expected = {
    ...binding,
    approvalSha256: approval.expected,
    drainSha256: drain.expected,
    epoch: id,
    phase,
    registryRevision: registryRevision + (phase === "selected" ? 1 : 0),
    schema: 1,
    unknowns: [],
  };
  function guard() {
    ensure(equal(lease.current(), expected), "cutover-lease");
    ensure(equal(approvalValue(), value), "cutover-approval");
    ensure(equal(drainValue(), record), "cutover-drain");
  }
  guard();
  const git = systemGit(context.env);
  function authority() {
    const current = fileAuthority(git, layout, legacyStorePath(layout));
    ensure(current && digest(current.receipt) === authorityDigest, "cutover-authority");
    return current.path;
  }
  const lock = lstatSync(layout.registryLock);
  ensure(lock.isFile() && lock.nlink === 1, "cutover-lock");
  const path = authority();
  const previous = generation(path, selection);
  ensure(previous?.checkpoint.schema === 4, "cutover-checkpoint");
  const tail = journalFor(path, previous);
  const fence = { digest: approval.expected, head, id };
  const pending = {
    approvalSha256: approval.expected,
    drainSha256: drain.expected,
    fence,
    mappingSha256,
    phase: "pending",
    publicRole,
    registry,
    revision: registryRevision + 1,
    schema: 2,
    selection,
    storedRole,
  };
  const selected = { ...pending, phase: "selected" };
  const successor = join(path, `successor-${id}`);
  const journal = join(successor, "journal");
  const batches = join(journal, "batches");
  const marker = join(successor, MARKER);
  const receipt = { schema: 1, selectorSha256: digest(selected) };
  function verifyInputs() {
    guard();
    ensure(
      equal(layout, loadLayout(root)) &&
        digest(readRegular(layout.configFile)) === proof.configDigest &&
        digest(readRegular(layout.routeFile) ?? null) === proof.routeDigest,
      "cutover-routing",
    );
    ensure(equal(activeSelection(path), selection), "cutover-generation");
    for (const dir of [layout.handoffsDir, join(path, "roles"), join(tail.path, "roles")]) {
      const stat = lstatSync(dir, { throwIfNoEntry: false });
      ensure(
        !stat ||
          (stat.isDirectory() && !lstatSync(join(dir, publicRole), { throwIfNoEntry: false })),
        "cutover-target-occupied",
      );
    }
    if (disposition) {
      const entry = registry.transfers[disposition.index];
      ensure(entry, "cutover-transfer");
      checkpointAbsent(layout, entry.checkpoint);
    }
  }
  function verifyPrefix(events: readonly StoredEvent[]) {
    const store = Store.openFileProjection(READ_ONLY_CLOCK, path, {
      checkpoint: { receipt: selection, value: previous!.checkpoint },
      journal: {
        events: () => [...events],
        withWriter() {
          throw new StoreError("store-read-only");
        },
      },
      records: () => [],
    });
    try {
      ensure(
        equal(store.verify().head, head) && store.index.replayDigest() === audit.projectionDigest,
        "cutover-projection",
      );
      if (disposition) {
        inspectTransfer(
          layout,
          registry,
          store,
          plan.evidenceSha256,
          storedRole,
          disposition.marker,
        );
      } else {
        roleAuthority(layout, registry, store, storedRole);
      }
      const question = store.index.get("questions", [decision]);
      ensure(!question || question.state === "answered", "cutover-decision");
    } finally {
      store.close();
    }
  }
  function assertSelector() {
    verifyInputs();
    ensure(equal(readRegular(layout.registryFile), selected), "cutover-selector");
    assertFileJournalFence(tail.path, fence);
    ensure(
      lstatSync(successor).isDirectory() &&
        lstatSync(journal, { throwIfNoEntry: false })?.isDirectory() &&
        lstatSync(batches, { throwIfNoEntry: false })?.isDirectory() &&
        equal(readRegular(marker), receipt),
      "cutover-successor",
    );
  }
  function initialise() {
    if (!lstatSync(successor, { throwIfNoEntry: false })) {
      mkdirSync(successor, { mode: 0o700 });
    }
    ensure(lstatSync(successor).isDirectory(), "cutover-successor");
    fsyncDirectory(path);
    const entries = readdirSync(successor);
    ensure(
      entries.every(
        (name) =>
          name === "journal" ||
          name === MARKER ||
          /^\.role-successor\.json\.\d+\.[a-f0-9]{12}\.tmp$/.test(name),
      ),
      "cutover-successor",
    );
    // Persist an empty batch directory so losing it later cannot look like first use.
    for (const dir of [journal, batches]) {
      if (!lstatSync(dir, { throwIfNoEntry: false })) {
        mkdirSync(dir, { mode: 0o700 });
      }
      ensure(lstatSync(dir).isDirectory(), "cutover-successor");
    }
    ensure(
      equal(readdirSync(journal), ["batches"]) && !readdirSync(batches).length,
      "cutover-successor",
    );
    fsyncDirectory(journal);
    if (!entries.includes(MARKER)) {
      writeJsonDurable(marker, receipt);
    }
    ensure(equal(readRegular(marker), receipt), "cutover-successor");
    fsyncDirectory(successor);
  }
  verifyInputs();
  return {
    assertSelector,
    audit: {
      admissionSha256: record.admissionSha256,
      approvalSha256: approval.expected,
      drainSha256: drain.expected,
      epoch: id,
      mappingSha256,
      registryRevision: selected.revision,
      schema: 1 as const,
      selectorSha256: receipt.selectorSha256,
      sourceHead: head,
    },
    authority,
    dispositionDecision: disposition?.decision,
    fence,
    head,
    initialise,
    layout,
    path,
    pending,
    previous,
    publicRole,
    registry,
    selected,
    selection,
    storedRole,
    successor,
    tail,
    verifyInputs,
    verifyPrefix,
  };
}

/** Initial selection and exact forward recovery use the same state machine. */
export function selectRoleCutover(
  context: StoreContext,
  lease: CutoverLease,
  request: CutoverRequest,
) {
  const state = qualify(context, lease, request, "drained");
  const { fence, layout, pending, registry, selected, successor, tail } = state;
  return withLock(
    layout.registryLock,
    () => {
      const current = readRegular(layout.registryFile);
      const result = {
        ...state.audit,
        phase: "selected" as const,
      };
      if (equal(current, selected)) {
        state.assertSelector();
        state.verifyPrefix(retiredFileJournalSnapshot(tail.path, fence, tail.baseline).events);
        fsyncDirectory(layout.varDir);
        state.assertSelector();
        return result;
      }
      const resume = equal(current, pending);
      ensure(resume || equal(current, registry), "cutover-registry");
      if (!resume) {
        ensure(
          !readFileJournalFence(tail.path) && !lstatSync(successor, { throwIfNoEntry: false }),
          "cutover-conflict",
        );
      }
      fenceFileJournal(
        tail.path,
        fence,
        (snapshot) => {
          state.verifyPrefix(snapshot.events);
          state.authority();
          generation(state.path, state.selection);
          state.verifyInputs();
          ensure(equal(readRegular(layout.registryFile), current), "cutover-registry");
          if (!resume) {
            writeJsonDurable(layout.registryFile, pending);
          }
          fsyncDirectory(layout.varDir);
          ensure(equal(readRegular(layout.registryFile), pending), "cutover-registry");
          state.verifyInputs();
        },
        () => {
          state.verifyInputs();
          state.authority();
          state.initialise();
          state.verifyInputs();
          ensure(equal(readRegular(layout.registryFile), pending), "cutover-registry");
          writeJsonDurable(layout.registryFile, selected);
          state.assertSelector();
        },
        undefined,
        tail.baseline,
        "require-clean",
      );
      return result;
    },
    LOCK,
  );
}

/** Open the immutable prefix plus the selected continuation. No old-format fallback. */
export function openRoleContinuation(
  context: StoreContext,
  lease: CutoverLease,
  request: CutoverRequest,
  mode?: "inspect" | "command",
) {
  const state = qualify(context, lease, request, "selected");
  const { fence, layout, previous, registry, selection, successor, tail } = state;
  const shared = { ...LOCK, shared: true };
  return withLock(
    layout.registryLock,
    () => {
      state.assertSelector();
      const frozen = retiredFileJournalSnapshot(tail.path, fence, tail.baseline).events;
      state.verifyPrefix(frozen);
      const keys = new Set([...tail.baseline!.keys, ...frozen.map((event) => event.key)]);
      const next = openFileJournal(
        successor,
        { head: fence.head, keys },
        mode === "inspect" ? mode : undefined,
      );
      const registration = selectedRegistry(
        layout,
        { ...registry, revision: state.selected.revision },
        state.storedRole,
        state.publicRole,
        state.audit.selectorSha256,
        lease.openSha256,
      );
      function checked<T extends readonly StoredEvent[]>(events: T, commit = false): T {
        registration.check(events, commit);
        ensure(
          events.every(
            (event) =>
              event.actor.role !== state.publicRole && !refersToRole(state.publicRole, event),
          ),
          "cutover-public-reference",
        );
        return events;
      }
      const store = Store.openFileProjection(
        mode === "inspect" ? READ_ONLY_CLOCK : context.clock,
        successor,
        {
          assertCurrent: state.assertSelector,
          checkpoint: { receipt: selection, value: previous.checkpoint },
          journal: {
            events(after = 0) {
              state.assertSelector();
              return [
                ...frozen.filter((event) => event.seq > after),
                ...checked(next.events(Math.max(after, fence.head.seq))),
              ];
            },
            withWriter(run) {
              return withLock(
                layout.registryLock,
                () => {
                  state.assertSelector();
                  return next.withWriter((writer) => {
                    state.assertSelector();
                    return run({
                      commit(events, records) {
                        state.authority();
                        generation(state.path, selection);
                        state.assertSelector();
                        writer.commit(checked(events, true), records);
                      },
                      events(after) {
                        return checked(writer.events(after));
                      },
                    });
                  });
                },
                registration.writing ? LOCK : shared,
              );
            },
          },
          records: recordWriter(
            layout,
            () => {
              state.assertSelector();
              return registration.registry;
            },
            fence.head.seq,
          ),
        },
      );
      try {
        state.assertSelector();
        store.verify();
        registration.replay(store, fence.head.seq);
        const openedHead = store.head();
        function assertSnapshot() {
          ensure(mode !== undefined, "cutover-reader-required");
          const expected = mode === "command" ? store.head() : openedHead;
          store.refresh();
          ensure(equal(expected, store.head()), "cutover-read-changed");
        }
        function publish<T>(output: () => T): T {
          return withLock(
            layout.registryLock,
            () => {
              state.authority();
              generation(state.path, selection);
              assertSnapshot();
              return output();
            },
            shared,
          );
        }
        function readRegistry() {
          assertSnapshot();
          return structuredClone(registration.registry);
        }
        return {
          assertSnapshot,
          audit: state.audit,
          dispositionDecision: state.dispositionDecision,
          get identity() {
            return registration.identity;
          },
          layout,
          publish,
          readRegistry,
          selectHarness(revision: number, scope: HarnessSelection) {
            ensure(mode === "command" && lease.openSha256, "cutover-registry-admission");
            assertSnapshot();
            return registration.selectHarness(store, revision, scope);
          },
          selectedAt: registration.selectedAt,
          selection,
          store,
          writable: mode === "command",
        };
      } catch (error) {
        store.close();
        throw error;
      }
    },
    shared,
  );
}
