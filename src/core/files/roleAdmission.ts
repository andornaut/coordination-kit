// A deployment pin is fixed at process launch. A controller closes admission before
// waiting for admitted work. Its durable stop survives process death and lock release.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";

import { isRecord } from "../encoding/pyjson.ts";
import { isCanonicalUuid } from "../ids.ts";
import { fsyncDirectory, writeJsonDurable } from "./durable.ts";
import { withLock } from "./lock.ts";

const consumers = ["appCoordinator", "coordinationKit", "deliveryKit"] as const;
type Consumer = (typeof consumers)[number];
const LOCK = { nonBlocking: true, readOnly: true };

export interface RoleAdmissionV1 {
  readonly directory: string;
  readonly epoch: string;
  readonly openSha256: string;
  readonly consumer: Consumer;
  readonly buildSha256: string;
}
export type RoleClosureV1 = Pick<RoleAdmissionV1, "directory" | "epoch" | "openSha256">;

function requireState(ok: unknown): asserts ok {
  if (!ok) {
    throw new Error("role-admission-refused");
  }
}
function digest(input: Buffer | string) {
  return createHash("sha256").update(input).digest("hex");
}
function pin(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value) && !/^0+$/.test(value);
}

/** Fingerprint the stable, owner-provisioned pair before issuing deployment pins. */
export function roleAdmissionLockIdV1(directory: string): string {
  requireState(realpathSync(directory) === directory && lstatSync(directory).isDirectory());
  const ids = ["control.lock", "admission.lock"].map((name) => {
    const stat = lstatSync(join(directory, name), { bigint: true });
    requireState(stat.isFile() && stat.nlink === 1n && stat.size === 0n);
    return [stat.dev, stat.ino, stat.ctimeNs].join("/");
  });
  return digest(JSON.stringify([directory, ...ids]));
}

function load(directory: string) {
  const file = join(directory, "admission.json");
  const stat = lstatSync(file);
  requireState(stat.isFile() && stat.nlink === 1);
  const bytes = readFileSync(file);
  const value: unknown = JSON.parse(bytes.toString("utf8"));
  requireState(
    isRecord(value) &&
      value.schema === 1 &&
      isCanonicalUuid(value.epoch) &&
      value.lockId === roleAdmissionLockIdV1(directory),
  );
  const builds = value.consumers;
  requireState(
    isRecord(builds) &&
      equal(Object.keys(builds).sort(), consumers) &&
      consumers.every((key) => pin(builds[key])),
  );
  const { epoch, lockId, phase } = value;
  const base = { consumers: builds as Record<Consumer, string>, epoch, lockId, phase, schema: 1 };
  const replacement = value.replacement;
  if (phase === "open" && replacement !== undefined) {
    requireState(
      isRecord(replacement) &&
        pin(replacement.previousOpenSha256) &&
        pin(replacement.approvalSha256) &&
        isCanonicalUuid(replacement.cutoverEpoch) &&
        equal(value, {
          ...base,
          replacement: {
            approvalSha256: replacement.approvalSha256,
            cutoverEpoch: replacement.cutoverEpoch,
            previousOpenSha256: replacement.previousOpenSha256,
          },
        }),
    );
    checkStop(directory, replacement.previousOpenSha256, replacement.cutoverEpoch);
    checkIntent(directory, replacement.previousOpenSha256, value);
    requireState(bytes.equals(readFileSync(intentFile(directory, replacement.previousOpenSha256))));
  } else if (phase === "open") {
    requireState(equal(value, base));
  } else {
    requireState(
      (phase === "closing" || phase === "held") &&
        pin(value.openSha256) &&
        equal(value, { ...base, openSha256: value.openSha256 }),
    );
  }
  return { ...base, file, openSha256: value.openSha256, replacement, sha256: digest(bytes) };
}

function stopFile(directory: string, openSha256: string) {
  return join(directory, `closed-${openSha256}.json`);
}

/** Hold across the entire effect, including asynchronous completion and receipts. */
export async function withRoleAdmissionV1<T>(
  binding: RoleAdmissionV1,
  run: () => Promise<T> | T,
): Promise<T> {
  const { buildSha256, consumer, directory, epoch, openSha256 } = binding;
  requireState(consumers.includes(consumer) && pin(openSha256));
  function check() {
    const state = load(directory);
    requireState(
      state.phase === "open" &&
        state.sha256 === openSha256 &&
        state.epoch === epoch &&
        state.consumers[consumer] === buildSha256 &&
        !lstatSync(stopFile(directory, openSha256), { throwIfNoEntry: false }),
    );
  }
  check();
  return withLock(
    join(directory, "admission.lock"),
    async () => {
      check();
      return run();
    },
    { ...LOCK, shared: true },
  );
}

function checkStop(directory: string, openSha256: string, epoch: string) {
  const path = stopFile(directory, openSha256);
  const stat = lstatSync(path);
  requireState(
    stat.isFile() &&
      stat.nlink === 1 &&
      equal(JSON.parse(readFileSync(path, "utf8")), { epoch, openSha256, schema: 1 }),
  );
}

/** A busy drain has already stopped new admissions. Retry only with the same pins. */
export function closeRoleAdmissionV1({ directory, epoch, openSha256 }: RoleClosureV1) {
  requireState(isCanonicalUuid(epoch) && pin(openSha256));
  const lockId = roleAdmissionLockIdV1(directory);
  return withLock(
    join(directory, "control.lock"),
    () => {
      const state = load(directory);
      requireState(state.lockId === lockId);
      const closing = {
        consumers: state.consumers,
        epoch,
        lockId,
        openSha256,
        phase: "closing",
        schema: 1,
      };
      const stop = stopFile(directory, openSha256);
      if (state.phase === "open") {
        requireState(state.sha256 === openSha256 && state.epoch !== epoch);
        if (!lstatSync(stop, { throwIfNoEntry: false })) {
          // Only the controller can publish here. Rename avoids an interrupted two-link publication.
          writeJsonDurable(stop, { epoch, openSha256, schema: 1 });
        }
        checkStop(directory, openSha256, epoch);
        writeJsonDurable(state.file, closing);
      } else {
        requireState(state.epoch === epoch && state.openSha256 === openSha256);
        checkStop(directory, openSha256, epoch);
      }
      return withLock(
        join(directory, "admission.lock"),
        () => {
          const current = load(directory);
          requireState(
            current.lockId === lockId &&
              current.epoch === epoch &&
              current.openSha256 === openSha256 &&
              equal(current.consumers, state.consumers),
          );
          if (current.phase === "closing") {
            writeJsonDurable(state.file, { ...closing, phase: "held" });
          }
          fsyncDirectory(directory);
          const held = load(directory);
          requireState(
            held.phase === "held" &&
              held.lockId === lockId &&
              held.epoch === epoch &&
              held.openSha256 === openSha256 &&
              equal(held.consumers, state.consumers),
          );
          checkStop(directory, openSha256, epoch);
          return { admissionSha256: held.sha256, epoch };
        },
        LOCK,
      );
    },
    LOCK,
  );
}

/** Internal selector port. No generic exclusive callback is exported by the package. */
export async function withClosedAdmission<T>(
  directory: string,
  run: (
    check: () => { epoch: string; admissionSha256: string; consumers: Record<Consumer, string> },
  ) => Promise<T>,
): Promise<T> {
  const lockId = roleAdmissionLockIdV1(directory);
  return withLock(
    join(directory, "control.lock"),
    () => {
      requireState(roleAdmissionLockIdV1(directory) === lockId);
      return withLock(
        join(directory, "admission.lock"),
        () => {
          const initial = load(directory);
          function check() {
            const held = load(directory);
            requireState(
              held.phase === "held" &&
                held.lockId === lockId &&
                held.sha256 === initial.sha256 &&
                pin(held.openSha256),
            );
            checkStop(directory, held.openSha256, held.epoch);
            return { admissionSha256: held.sha256, consumers: held.consumers, epoch: held.epoch };
          }
          check();
          return run(check);
        },
        LOCK,
      );
    },
    LOCK,
  );
}

interface Replacement {
  readonly approvalSha256: string;
  readonly cutoverEpoch: string;
  readonly previousOpenSha256: string;
}
interface Deployment {
  readonly epoch: string;
  readonly consumers: Record<Consumer, string>;
  readonly replacement: Replacement;
}

function intentFile(directory: string, previous: string) {
  return join(directory, `replacement-${previous}.json`);
}
function checkIntent(directory: string, previous: string, expected: unknown) {
  const file = intentFile(directory, previous);
  const stat = lstatSync(file);
  requireState(
    stat.isFile() && stat.nlink === 1 && equal(JSON.parse(readFileSync(file, "utf8")), expected),
  );
}

export function checkDeployment(directory: string, deployment: Deployment, openSha256: string) {
  const current = load(directory);
  requireState(
    current.phase === "open" &&
      current.sha256 === openSha256 &&
      current.epoch === deployment.epoch &&
      equal(current.replacement, deployment.replacement) &&
      equal(current.consumers, deployment.consumers) &&
      !lstatSync(stopFile(directory, openSha256), { throwIfNoEntry: false }),
  );
}

// Both the immutable intent and the publication are atomic under the same controller.
// Never consume a different approval on retry, even after a crash between the two.
export function replaceAdmission(
  directory: string,
  deployment: Deployment,
  heldSha256: string,
  previous: unknown,
  verify: (check: () => void, stage: () => void, publish: () => void) => void,
) {
  const lockId = roleAdmissionLockIdV1(directory);
  const { consumers: builds, epoch, replacement } = deployment;
  const { approvalSha256, cutoverEpoch, previousOpenSha256 } = replacement;
  requireState(
    pin(previousOpenSha256) &&
      pin(approvalSha256) &&
      isCanonicalUuid(epoch) &&
      epoch !== cutoverEpoch &&
      isCanonicalUuid(cutoverEpoch) &&
      isRecord(previous) &&
      isCanonicalUuid(previous.epoch) &&
      previous.epoch !== epoch &&
      previous.epoch !== cutoverEpoch,
  );
  requireState(
    equal(Object.keys(builds).sort(), consumers) && consumers.every((key) => pin(builds[key])),
  );
  const previousEpoch = previous.epoch;
  const next = { consumers: builds, epoch, lockId, phase: "open", replacement, schema: 1 };
  const intent = intentFile(directory, previousOpenSha256);
  return withLock(
    join(directory, "control.lock"),
    () =>
      withLock(
        join(directory, "admission.lock"),
        () => {
          const initial = load(directory);
          function check() {
            const current = load(directory);
            requireState(current.lockId === lockId && current.sha256 === initial.sha256);
            checkStop(directory, previousOpenSha256, cutoverEpoch);
            if (initial.phase === "open") {
              checkDeployment(directory, deployment, initial.sha256);
            } else {
              requireState(
                initial.phase === "held" &&
                  initial.sha256 === heldSha256 &&
                  initial.epoch === cutoverEpoch &&
                  initial.openSha256 === previousOpenSha256 &&
                  equal(previous, {
                    consumers: initial.consumers,
                    epoch: previousEpoch,
                    lockId,
                    phase: "open",
                    schema: 1,
                  }),
              );
            }
          }
          check();
          verify(
            check,
            () => {
              check();
              if (!lstatSync(intent, { throwIfNoEntry: false })) {
                writeJsonDurable(intent, next);
              }
              checkIntent(directory, previousOpenSha256, next);
            },
            () => {
              check();
              checkIntent(directory, previousOpenSha256, next);
              const retired = stopFile(directory, digest(readFileSync(intent)));
              requireState(!lstatSync(retired, { throwIfNoEntry: false }));
              if (initial.phase === "held") {
                writeJsonDurable(initial.file, next);
              }
            },
          );
          fsyncDirectory(directory);
          const openSha256 = load(directory).sha256;
          checkDeployment(directory, deployment, openSha256);
          return { approvalSha256, epoch, openSha256, schema: 1 as const };
        },
        LOCK,
      ),
    LOCK,
  );
}
