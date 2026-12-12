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
  if (phase === "open") {
    requireState(equal(value, base));
  } else {
    requireState(
      (phase === "closing" || phase === "held") &&
        pin(value.openSha256) &&
        equal(value, { ...base, openSha256: value.openSha256 }),
    );
  }
  return { ...base, file, openSha256: value.openSha256, sha256: digest(bytes) };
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
