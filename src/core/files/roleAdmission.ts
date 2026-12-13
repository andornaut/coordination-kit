// Validate existing held admission for recovery and checkout rebind. Never change its phase.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";

import { isRecord } from "../encoding/pyjson.ts";
import { isCanonicalUuid } from "../ids.ts";
import { withLock } from "./lock.ts";

const consumers = ["appCoordinator", "coordinationKit", "deliveryKit"] as const;
type Consumer = (typeof consumers)[number];
const LOCK = { nonBlocking: true, readOnly: true };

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
  requireState(
    phase === "held" &&
      pin(value.openSha256) &&
      equal(value, { ...base, openSha256: value.openSha256 }),
  );
  return { ...base, openSha256: value.openSha256, sha256: digest(bytes) };
}

function stopFile(directory: string, openSha256: string) {
  return join(directory, `closed-${openSha256}.json`);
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
