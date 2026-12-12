// Trusted owner entry. Approval for a selected hold never grants steady-state access.
import { isDeepStrictEqual as equal } from "node:util";

import { main } from "./cli.ts";
import { cutoverDirectory, validateCutover } from "./commands/roleControl.ts";
import { isRecord } from "./core/encoding/pyjson.ts";
import {
  checkDeployment,
  replaceAdmission,
  type RoleAdmissionV1,
  withRoleAdmissionV1,
} from "./core/files/roleAdmission.ts";
import { isCanonicalUuid } from "./core/ids.ts";
import { resolveConversation, resolveHarness } from "./registry/resolve.ts";
import type { Harness, Registry, RoleRecord } from "./registry/schema.ts";
import type { StoreGeneration } from "./store/context.ts";
import { READ_ONLY_CLOCK } from "./store/db.ts";
import { latestStoreReview } from "./store/eventCodec.ts";
import { verifiedWorkerForCaller } from "./store/files/workerProof.ts";
import { type RoleClaudeStreamV1, serveSelectedClaude } from "./store/messages/claudeChannel.ts";
import {
  type CutoverLease,
  type CutoverRequest,
  openRoleContinuation,
} from "./store/roleCutover.ts";
import { type PinnedEvidence, pinnedEvidence } from "./store/roleEvidence.ts";
import { nativeContext, type RoleNativeProviderV1 } from "./store/selectedNative.ts";
import { ensure } from "./store/types.ts";

type Selected = ReturnType<CutoverLease["current"]>;
export interface RoleSuccessorRequestV1 {
  readonly schema: 1;
  readonly cutover: CutoverRequest;
  readonly predecessor: PinnedEvidence;
  readonly approval: PinnedEvidence;
}
export interface RoleSuccessorProviderV1 {
  current(): {
    readonly schema: 1;
    readonly phase: "opening" | "open";
    readonly epoch: string;
    readonly consumers: Selected["consumers"];
    readonly replacementSha256: string;
    readonly selected: Selected;
    readonly unknowns: readonly string[];
  };
}

function qualify(
  provider: RoleSuccessorProviderV1,
  input: RoleSuccessorRequestV1,
  phase: "opening" | "open",
) {
  const { approval, cutover, predecessor, schema } = input;
  ensure(
    schema === 1 && equal(input, { approval, cutover, predecessor, schema }),
    "replacement-schema",
  );
  validateCutover(cutover, { kind: "verify" });
  const directory = cutoverDirectory(cutover);
  const evidence = (kind: "predecessor" | "replacement" | "cutover", pin: PinnedEvidence) =>
    pinnedEvidence(cutover.plan.directory, cutover.root, kind, pin);
  const previous = evidence("predecessor", predecessor);
  const original = evidence("cutover", cutover.approval);
  const record = evidence("replacement", approval);
  ensure(
    isRecord(original) &&
      isRecord(record) &&
      isRecord(record.selected) &&
      isRecord(record.consumers),
    "replacement-approval",
  );
  const { decision, epoch, evidenceSha256, selected } = record;
  const consumers = record.consumers as Selected["consumers"];
  ensure(
    isCanonicalUuid(epoch) &&
      isCanonicalUuid(selected.epoch) &&
      typeof selected.admissionSha256 === "string" &&
      typeof decision === "string" &&
      /^q-[a-z0-9-]{1,125}$/.test(decision) &&
      decision !== original.decision &&
      typeof evidenceSha256 === "string" &&
      /^[a-f0-9]{64}$/.test(evidenceSha256) &&
      !/^0+$/.test(evidenceSha256),
    "replacement-approval",
  );
  const replacement = {
    approvalSha256: approval.expected,
    cutoverEpoch: selected.epoch,
    previousOpenSha256: predecessor.expected,
  };
  const deployment = { consumers, epoch, replacement };
  function lease(check: () => void): CutoverLease {
    return {
      current() {
        const witness = structuredClone(provider.current());
        ensure(
          equal(witness, {
            consumers,
            epoch,
            phase,
            replacementSha256: approval.expected,
            schema: 1,
            selected: witness.selected,
            unknowns: [],
          }),
          "replacement-lease",
        );
        check();
        ensure(
          equal(record, evidence("replacement", approval)) &&
            equal(previous, evidence("predecessor", predecessor)),
          "replacement-evidence",
        );
        return witness.selected;
      },
    };
  }
  const decisionId = decision;
  function verify(view: StoreGeneration) {
    ensure(decisionId !== view.dispositionDecision, "replacement-approval");
    const question = view.store.index.get("questions", [decisionId]);
    ensure(!question || question.state === "answered", "replacement-decision");
    ensure(
      equal(record, {
        action: "open-role-successor",
        consumers,
        decision,
        epoch,
        evidenceSha256,
        previousOpenSha256: predecessor.expected,
        schema: 1,
        selected: { ...view.audit, kind: "select", phase: "selected" },
        selection: view.selection,
        unknowns: [],
      }),
      "replacement-approval",
    );
  }
  return {
    cutover,
    decision: decisionId,
    deployment,
    directory,
    heldSha256: selected.admissionSha256,
    lease,
    previous,
    verify,
  };
}

export function openRoleSuccessorV1(
  provider: RoleSuccessorProviderV1,
  input: RoleSuccessorRequestV1,
) {
  const state = qualify(provider, structuredClone(input), "opening");
  return replaceAdmission(
    state.directory,
    state.deployment,
    state.heldSha256,
    state.previous,
    (check, stage, publish) => {
      const view = openRoleContinuation(
        { clock: READ_ONLY_CLOCK, env: {} },
        state.lease(check),
        state.cutover,
        "inspect",
      );
      try {
        state.verify(view);
        ensure(equal(view.store.verify().head, view.audit.sourceHead), "replacement-head");
        view.publish(stage);
        view.publish(publish);
      } finally {
        view.store.close();
      }
    },
  );
}

async function withSuccessorView<T>(
  provider: RoleSuccessorProviderV1,
  input: RoleSuccessorRequestV1,
  binding: RoleAdmissionV1,
  nativeProvider: RoleNativeProviderV1 | undefined,
  body: (context: {
    pin: RoleAdmissionV1;
    native: ReturnType<typeof nativeContext> | undefined;
    check: () => void;
    inspect: <R>(run: (view: StoreGeneration) => R) => R;
  }) => T | Promise<T>,
) {
  const pin = structuredClone(binding);
  ensure(pin.consumer === "coordinationKit", "replacement-consumer");
  return withRoleAdmissionV1(pin, async () => {
    const state = qualify(provider, structuredClone(input), "open");
    ensure(state.directory === pin.directory, "replacement-directory");
    const native = nativeProvider ? nativeContext(pin, nativeProvider) : undefined;
    const currentLease = state.lease(() => {
      native?.check();
      checkDeployment(pin.directory, state.deployment, pin.openSha256);
    });
    const lease = { ...currentLease, openSha256: pin.openSha256 };
    const initial = lease.current();
    const check = () => ensure(equal(lease.current(), initial), "native-lease-stale");
    function inspect<R>(run: (view: StoreGeneration) => R) {
      const view = openRoleContinuation(
        { clock: READ_ONLY_CLOCK, env: {} },
        lease,
        state.cutover,
        "inspect",
      );
      try {
        state.verify(view);
        native?.verify(view);
        return run(view);
      } finally {
        view.store.close();
      }
    }
    return body({ pin, native, check, inspect });
  });
}

export interface RoleSuccessorRegistryV1 {
  readonly schema: 1;
  readonly epoch: string;
  readonly openSha256: string;
  readonly selectorSha256: string;
  readonly revision: number;
  readonly harness: Harness;
  readonly host: Registry["host"];
  readonly operations: Registry["operations"];
  readonly roles: Readonly<
    Record<
      string,
      RoleRecord & {
        readonly publicName: string;
        readonly storedRole: string;
        readonly effectiveHarness: Harness;
        readonly conversation: string | null;
      }
    >
  >;
}

/** Launcher discovery under owner admission, before a native session exists. */
export function readRoleSuccessorRegistryV1(
  provider: RoleSuccessorProviderV1,
  input: RoleSuccessorRequestV1,
  binding: RoleAdmissionV1,
  expectedRevision: number | null,
): Promise<RoleSuccessorRegistryV1> {
  return withSuccessorView(provider, input, binding, undefined, ({ check, inspect, pin }) =>
    inspect((view) => {
      const registry = view.readRegistry();
      ensure(
        expectedRevision === null || registry.revision === expectedRevision,
        "successor-registry-revision",
      );
      const roles = Object.fromEntries(
        Object.entries(registry.roles).map(([storedRole, record]) => {
          const publicName = view.identity.publicName(storedRole);
          return [
            publicName,
            {
              ...record,
              publicName,
              storedRole,
              effectiveHarness: resolveHarness(registry, storedRole),
              conversation: resolveConversation(registry, storedRole),
            },
          ] as const;
        }),
      );
      const operations = Object.fromEntries(
        Object.entries(registry.operations).map(([app, operation]) => [
          app,
          { ...operation, busOwner: view.identity.publicName(operation.busOwner) },
        ]),
      );
      return view.publish(() => {
        check();
        view.assertSnapshot();
        return {
          schema: 1 as const,
          epoch: pin.epoch,
          openSha256: pin.openSha256,
          selectorSha256: view.audit.selectorSha256,
          revision: registry.revision,
          harness: registry.harness,
          host: registry.host,
          roles,
          operations,
        };
      });
    }),
  );
}

/** Serve only the existing stream of the proved Claude session. */
export function serveRoleClaudeChannelV1(
  provider: RoleSuccessorProviderV1,
  input: RoleSuccessorRequestV1,
  binding: RoleAdmissionV1,
  nativeProvider: RoleNativeProviderV1,
  stream: RoleClaudeStreamV1,
) {
  return withSuccessorView(
    provider,
    input,
    binding,
    nativeProvider,
    ({ check, inspect, native }) => {
      ensure(native, "native-custody");
      return serveSelectedClaude(native, check, inspect, stream);
    },
  );
}

/** A current review observation for the verified parent. Never grants child command access. */
export function inspectRoleWorkerV1(
  provider: RoleSuccessorProviderV1,
  input: RoleSuccessorRequestV1,
  binding: RoleAdmissionV1,
  nativeProvider: RoleNativeProviderV1,
  workerNativeId: string,
) {
  return withSuccessorView(provider, input, binding, nativeProvider, ({ check, inspect, native }) =>
    inspect((view) => {
      ensure(native, "native-custody");
      const caller = native.caller;
      ensure(caller?.harness === "codex" && native.recipient === null, "worker-parent");
      const registry = view.readRegistry();
      const review = latestStoreReview(view.store);
      ensure(review && review.seq > view.audit.sourceHead.seq, "worker-review");
      return view.publish(() => {
        check();
        const proof = verifiedWorkerForCaller(
          registry,
          review,
          new Date().toISOString(),
          workerNativeId,
        );
        ensure(
          proof &&
            proof.parentNativeId === caller.conversation &&
            view.identity.publicName(proof.parentRole) === caller.role,
          "worker-unverified",
        );
        return {
          ...proof,
          epoch: native.epoch,
          parentRole: caller.role,
          reviewSeq: review.seq,
          schema: 1 as const,
          selectorSha256: view.audit.selectorSha256,
          storedParentRole: proof.parentRole,
        };
      });
    }),
  );
}

/** Dispatch only commands supported by the selected generation, under the deployed CK pin. */
export async function runRoleSuccessorV1(
  provider: RoleSuccessorProviderV1,
  input: RoleSuccessorRequestV1,
  binding: RoleAdmissionV1,
  argv: readonly string[],
  nativeProvider?: RoleNativeProviderV1,
) {
  const pin = structuredClone(binding);
  const args = [...argv];
  ensure(pin.consumer === "coordinationKit", "replacement-consumer");
  return withRoleAdmissionV1(pin, async () => {
    const state = qualify(provider, structuredClone(input), "open");
    ensure(state.directory === pin.directory, "replacement-directory");
    const native = nativeProvider ? nativeContext(pin, nativeProvider) : undefined;
    const check = () => {
      native?.check();
      checkDeployment(pin.directory, state.deployment, pin.openSha256);
    };
    check();
    const lease = { ...state.lease(check), openSha256: pin.openSha256 };
    let stdout = "",
      stderr = "";
    const code = await main(
      {
        cwd: state.cutover.root,
        env: native?.env ?? {},
        err: (text) => (stderr += text),
        out: (text) => (stdout += text),
      },
      ["--coordinator-root", state.cutover.root, ...args],
      {
        lease,
        ...(native ? { native } : {}),
        request: state.cutover,
        successor: state.verify,
        successorDecision: state.decision,
      },
    );
    return { code, stderr, stdout };
  });
}
