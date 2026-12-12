import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { readJson, writeJsonDurable } from "./durable.ts";
import { holdLock, LockBusy } from "./lock.ts";
import {
  closeRoleAdmissionV1,
  roleAdmissionLockIdV1,
  withRoleAdmissionV1,
} from "./roleAdmission.ts";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "admission-"));
  const file = join(directory, "admission.json");
  const control = join(directory, "control.lock");
  writeFileSync(control, "");
  writeFileSync(join(directory, "admission.lock"), "");
  const consumers = {
    appCoordinator: "1".repeat(64),
    coordinationKit: "2".repeat(64),
    deliveryKit: "3".repeat(64),
  };
  const epoch = randomUUID();
  writeJsonDurable(file, {
    consumers,
    epoch,
    lockId: roleAdmissionLockIdV1(directory),
    phase: "open",
    schema: 1,
  });
  const open = readFileSync(file);
  const openSha256 = createHash("sha256").update(open).digest("hex");
  const binding = {
    buildSha256: consumers.deliveryKit,
    consumer: "deliveryKit",
    directory,
    epoch,
    openSha256,
  } as const;
  const close = { directory, epoch: randomUUID(), openSha256 };
  return { binding, close, consumers, control, file, open };
}

describe("shared role admission", () => {
  it("closes across processes before a final receipt and resumes only the pinned drain", async () => {
    const { binding, close, file, open } = fixture();
    const modulePath = existsSync("dist/shared.js")
      ? "@andornaut/coordination-kit/build/shared"
      : "./src/shared.ts";
    const child = () =>
      spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
 import {closeRoleAdmissionV1,LockBusy} from "${modulePath}";
 import {readFileSync} from "node:fs";
 try {process.stdout.write(JSON.stringify(closeRoleAdmissionV1(JSON.parse(readFileSync(0,"utf8")))))}
 catch(e){if(!(e instanceof LockBusy)) throw e;process.exitCode=75}
 `,
        ],
        { input: JSON.stringify(close), encoding: "utf8", env: {} },
      );
    const events: string[] = [];
    const start = () => events.push("restart");
    await withRoleAdmissionV1(binding, async () => {
      await Promise.resolve();
      const first = child();
      expect(first.status, first.stderr).toBe(75);
      expect(readJson(file)).toMatchObject({ phase: "closing", epoch: close.epoch });
      await expect(withRoleAdmissionV1(binding, start)).rejects.toThrow("role-admission-refused");
      expect(() => closeRoleAdmissionV1({ ...close, epoch: randomUUID() })).toThrow(
        "role-admission-refused",
      );
      events.push("receipt");
    });
    const retry = child();
    expect(retry.status, retry.stderr).toBe(0);
    expect(JSON.parse(retry.stdout)).toEqual(closeRoleAdmissionV1(close));
    expect(readJson(file)).toMatchObject({ phase: "held", epoch: close.epoch });
    await expect(withRoleAdmissionV1(binding, start)).rejects.toThrow("role-admission-refused");
    writeFileSync(file, open);
    await expect(withRoleAdmissionV1(binding, start)).rejects.toThrow("role-admission-refused");
    expect(closeRoleAdmissionV1(close)).toEqual(JSON.parse(retry.stdout));
    expect(events).toEqual(["receipt"]);
  });
  it("admits exact builds concurrently and releases on failure", async () => {
    const { binding, close, consumers, control, file, open } = fixture();
    const lock = holdLock(control, { readOnly: true });
    try {
      expect(() => closeRoleAdmissionV1(close)).toThrow(LockBusy);
    } finally {
      lock.release();
    }
    expect(readFileSync(file)).toEqual(open);
    await expect(
      withRoleAdmissionV1(binding, () =>
        withRoleAdmissionV1(
          { ...binding, consumer: "appCoordinator", buildSha256: consumers.appCoordinator },
          () => {
            throw new Error("interrupted");
          },
        ),
      ),
    ).rejects.toThrow("interrupted");
    expect(closeRoleAdmissionV1(close).epoch).toBe(close.epoch);
  });
  it("refuses stale deployment pins and changed lock identity", async () => {
    const { binding, close, control } = fixture();
    const run = () => true;
    await expect(withRoleAdmissionV1({ ...binding, epoch: randomUUID() }, run)).rejects.toThrow(
      "role-admission-refused",
    );
    await expect(
      withRoleAdmissionV1({ ...binding, consumer: "coordinationKit" }, run),
    ).rejects.toThrow("role-admission-refused");
    await expect(
      withRoleAdmissionV1({ ...binding, openSha256: "9".repeat(64) }, run),
    ).rejects.toThrow("role-admission-refused");
    renameSync(control, `${control}.old`);
    writeFileSync(control, "");
    await expect(withRoleAdmissionV1(binding, run)).rejects.toThrow("role-admission-refused");
    expect(() => closeRoleAdmissionV1(close)).toThrow("role-admission-refused");
  });
});
