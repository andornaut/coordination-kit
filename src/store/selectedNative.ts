// Only the trusted embedding process can supply native custody. No ambient socket or identity.
import { isDeepStrictEqual as equal } from "node:util";

import type { RpcClient } from "../adapters/codex/rpc.ts";
import { stateRoot } from "../core/configuration/stateRoot.ts";
import { isRecord } from "../core/encoding/pyjson.ts";
import type { RoleAdmissionV1 } from "../core/files/roleAdmission.ts";
import { isCanonicalUuid } from "../core/ids.ts";
import { resolveConversation, resolveHarness } from "../registry/resolve.ts";
import type { Harness } from "../registry/schema.ts";
import type { StoreGeneration } from "./context.ts";
import { NATIVE_ID_VARIABLES, resolveCaller } from "./sessions/identity.ts";
import { ensure } from "./types.ts";

interface Binding {
  readonly role: string;
  readonly harness: Harness;
  readonly conversation: string;
}
export interface RoleNativeProviderV1 {
  current(): {
    readonly schema: 1;
    readonly epoch: string;
    readonly openSha256: string;
    readonly caller: Binding | null;
    readonly recipient: Binding | null;
    readonly stateRoot: string | null;
    readonly custody: "held";
    readonly unknowns: readonly string[];
  };
  /** A fresh connection to the qualified recipient's existing Codex control endpoint. */
  connect?(): Promise<RpcClient>;
}

export function nativeContext(pin: RoleAdmissionV1, provider: RoleNativeProviderV1) {
  const witness = structuredClone(provider.current());
  const { caller, recipient, stateRoot: receiptRoot } = witness;
  ensure(
    recipient === null ? receiptRoot === null : typeof receiptRoot === "string",
    "native-state-root",
  );
  for (const binding of [caller, recipient]) {
    ensure(
      binding === null ||
        (isRecord(binding) &&
          typeof binding.role === "string" &&
          isCanonicalUuid(binding.conversation) &&
          (binding.harness === "codex" || binding.harness === "claude") &&
          equal(binding, {
            conversation: binding.conversation,
            harness: binding.harness,
            role: binding.role,
          })),
      "native-binding",
    );
  }
  ensure(
    equal(witness, {
      caller,
      custody: "held",
      epoch: pin.epoch,
      openSha256: pin.openSha256,
      recipient,
      schema: 1,
      stateRoot: receiptRoot,
      unknowns: [],
    }),
    "native-custody",
  );
  const connect = provider.connect?.bind(provider);
  let verifyRoot: (() => void) | undefined;
  function check() {
    ensure(equal(witness, provider.current()), "native-custody");
    verifyRoot?.();
  }
  const env: NodeJS.ProcessEnv = caller
    ? { [NATIVE_ID_VARIABLES[caller.harness]]: caller.conversation }
    : {};
  function verify(view: StoreGeneration) {
    const registry = view.readRegistry();
    for (const route of [caller, recipient]) {
      if (route === null) {
        continue;
      }
      const stored = view.identity.storedRole(route.role);
      const record = registry.roles[stored];
      ensure(
        record?.ownership === "active" &&
          (record.phase === undefined || record.phase === "active") &&
          resolveHarness(registry, stored) === route.harness &&
          resolveConversation(registry, stored) === route.conversation &&
          resolveCaller(registry, {}, { nativeId: route.conversation }).role === stored,
        "native-binding",
      );
    }
    if (recipient) {
      const worktrees = Object.values(registry.roles).map((record) => record.worktree);
      verifyRoot = () =>
        ensure(stateRoot(view.layout, worktrees) === receiptRoot, "native-state-root");
    }
    check();
  }
  return { caller, check, connect, env, receiptRoot, recipient, verify };
}
export type SelectedNative = ReturnType<typeof nativeContext>;

export type NativeGeneration = Pick<StoreGeneration, "identity" | "native">;

/** Match the public address while keeping the journal role in stored form. */
export function hasSelectedRecipient(generation: NativeGeneration, role: string): boolean {
  const native = generation.native;
  return (
    native?.connect !== undefined &&
    native.recipient?.harness === "codex" &&
    generation.identity.storedRole(native.recipient.role) === role
  );
}

export async function connectSelectedRecipient(
  generation: NativeGeneration,
  role: string,
  conversation: string,
  beforeAdd?: () => boolean,
): Promise<RpcClient> {
  const native = generation.native;
  ensure(
    hasSelectedRecipient(generation, role) &&
      native?.connect &&
      native.recipient?.conversation === conversation,
    "native-recipient",
  );
  native.check();
  const client = await native.connect();
  return {
    call(method, params, deadline) {
      native.check();
      if (method === "thread/queue/add") {
        ensure(beforeAdd?.() === true, "native-clearance");
      }
      return client.call(method, params, deadline);
    },
    close: () => client.close(),
  };
}
