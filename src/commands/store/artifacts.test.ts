import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { main } from "../../cli.ts";
import { EXIT_INVALID, EXIT_OK } from "../../core/cli/io.ts";
import { systemGit } from "../../core/git.ts";
import { TEST_CONTEXT } from "../../core/testFixtures.ts";
import { Store } from "../../store/db.ts";
import { sendMessage } from "../../store/messages/messages.ts";
import { ART, COORDINATOR, GAME, storeFixture, TECH } from "../../store/testStore.ts";
import { startWork } from "../../store/work-records/work.ts";

const TECH_ROLE = `${GAME}/tech`;
const ART_ROLE = `${GAME}/art`;
const PURPOSE = "Temporary verification output";
const EXPIRY = "After the exact check is reviewed";

it("binds a message operation to an exact original and a party to it", async () => {
  const { base, layout, root } = storeFixture();
  const original = "00000000-0000-4000-8000-000000000123";
  const store = Store.forLayout(TEST_CONTEXT, layout);
  try {
    sendMessage(
      store,
      { nativeId: TECH, role: TECH_ROLE },
      { body: "Attached check follows", id: original, intent: "queue", to: ART_ROLE },
    );
  } finally {
    store.close();
  }
  const run = cli(root);
  const ref = `message:${original}`;
  const command = [
    "artifact",
    "track",
    "--path",
    join(base, "review-output"),
    "--operation",
    ref,
    "--purpose",
    PURPOSE,
    "--expires",
    EXPIRY,
    "--native-id",
  ];
  expect(await run(...command, COORDINATOR)).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: artifact-original-party-required\n",
    out: "",
  });
  expect(parsed(await run(...command, ART))).toMatchObject({
    artifact: { owner: ART_ROLE, subject: { kind: "operation", ref } },
  });
});

it("keeps scratch visible as an orphan when an operation cannot be verified", async () => {
  const { base, root } = storeFixture();
  const scratch = join(base, "temporary-artifacts");
  const path = join(scratch, "unverified-output");
  mkdirSync(scratch);
  writeFileSync(path, "unverified output\n");

  const run = cli(root);
  const rejected = async (ref: string, error: string) => {
    expect(
      await run(
        "artifact",
        "track",
        "--path",
        path,
        "--operation",
        ref,
        "--purpose",
        PURPOSE,
        "--expires",
        EXPIRY,
        "--native-id",
        TECH,
      ),
    ).toMatchObject({ code: EXIT_INVALID, err: `coordination-kit: ${error}\n`, out: "" });
  };
  await rejected("review:invented", "unsupported-artifact-operation");
  await rejected("message:invented", "invalid-artifact-original");
  await rejected("message:00000000-0000-4000-8000-000000000124", "artifact-original-missing");
  expect(parsed(await run("artifact", "list", "--under", scratch))).toMatchObject({
    artifacts: [],
    orphans: [path],
  });
});

function cli(root: string, env: NodeJS.ProcessEnv = {}) {
  return async (...args: string[]) => {
    let out = "";
    let err = "";
    const code = await main(
      { cwd: root, env, err: (text) => (err += text), out: (text) => (out += text) },
      ["--root", root, ...args],
    );
    return { code, err, out };
  };
}

function parsed<T>({ code, err, out }: { code: number; err: string; out: string }) {
  expect(code, err).toBe(EXIT_OK);
  expect(err).toBe("");
  return JSON.parse(out) as T;
}

it("tracks exact shared work artifacts, enforces owner closure, and audits known scratch", async () => {
  const { base, layout, root } = storeFixture();
  const techWork = "archie-0001";
  const artWork = "archie-0002";
  const store = Store.forLayout(TEST_CONTEXT, layout);
  try {
    startWork(
      store,
      { nativeId: TECH, role: TECH_ROLE },
      {
        owner: TECH_ROLE,
        parent: null,
        ref: { id: techWork, repository: GAME },
      },
    );
    startWork(
      store,
      { nativeId: ART, role: ART_ROLE },
      {
        owner: ART_ROLE,
        parent: null,
        ref: { id: artWork, repository: GAME },
      },
    );
  } finally {
    store.close();
  }

  const scratch = join(base, "temporary-artifacts");
  mkdirSync(scratch);
  const log = join(scratch, "gate.log");
  const capture = join(scratch, "capture.txt");
  const orphan = join(scratch, "unregistered.txt");
  const payload = "original verification bytes\n";
  writeFileSync(log, payload);
  writeFileSync(capture, "other owner's capture\n");
  writeFileSync(orphan, "requires ownership review\n");

  const run = cli(root);
  const track = (path: string, work: string, nativeId: string) => [
    "artifact",
    "track",
    "--path",
    path,
    "--work",
    work,
    "--purpose",
    PURPOSE,
    "--expires",
    EXPIRY,
    "--native-id",
    nativeId,
  ];
  expect(await run(...track(log, `chibis-way-home:${techWork}`, TECH))).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: artifact-work-not-live\n",
    out: "",
  });
  const ownerTrack = track(log, `${GAME}:${techWork}`, TECH);
  const first = parsed<{ artifact: { trackedSeq: number } }>(await run(...ownerTrack));
  expect(first).toEqual({
    artifact: {
      closed: null,
      expires: EXPIRY,
      owner: TECH_ROLE,
      path: log,
      purpose: PURPOSE,
      subject: { kind: "work", ref: `${GAME}:${techWork}` },
      trackedAt: expect.any(String),
      trackedSeq: expect.any(Number),
    },
    duplicate: false,
    schema: 1,
  });
  expect(first.artifact.trackedSeq).toBeGreaterThan(0);
  expect(parsed(await run(...ownerTrack))).toEqual({ ...first, duplicate: true });
  const other = parsed<{ artifact: unknown }>(
    await run(...track(capture, `${GAME}:${artWork}`, ART)),
  );

  const close = [
    "artifact",
    "close",
    "--path",
    log,
    "--tracked-seq",
    String(first.artifact.trackedSeq),
    "--evidence",
    "work/archie-0001#verified-output",
  ];
  expect(await run(...close, "--native-id", ART)).toMatchObject({
    code: EXIT_INVALID,
    err: "coordination-kit: artifact-owner-mismatch\n",
    out: "",
  });
  const closed = parsed<{ artifact: unknown }>(await run(...close, "--native-id", TECH));
  expect(closed).toEqual({
    artifact: {
      ...first.artifact,
      closed: {
        at: expect.any(String),
        evidence: "work/archie-0001#verified-output",
        seq: expect.any(Number),
      },
    },
    duplicate: false,
    schema: 1,
  });
  expect(readFileSync(log, "utf8")).toBe(payload);
  expect(parsed(await run(...close, "--native-id", TECH))).toEqual({ ...closed, duplicate: true });

  const missing = join(base, "unavailable-scratch");
  const audit = parsed<{ orphans: unknown; unavailable: unknown }>(
    await run("artifact", "list", "--under", scratch, "--under", missing),
  );
  expect(audit).toEqual({
    artifacts: [closed.artifact, other.artifact],
    orphans: [orphan],
    released: [closed.artifact],
    schema: 1,
    unavailable: [{ path: missing, reason: "missing" }],
  });
  expect(
    parsed(
      await run("artifact", "list", "--owner", TECH_ROLE, "--under", scratch, "--under", missing),
    ),
  ).toEqual({ ...audit, artifacts: [closed.artifact] });
  expect(readFileSync(log, "utf8")).toBe(payload);
});

it("tracks a standalone file-backed task through the same artifact command", async () => {
  const base = mkdtempSync(join(tmpdir(), "ck-artifacts-"));
  const root = join(base, "standalone-product");
  mkdirSync(root);
  systemGit({})(root, ["init", "-q", "--initial-branch=main"]);
  const run = cli(root, { CODEX_THREAD_ID: TECH });
  const setup = async (...args: string[]) => {
    const result = await run(...args);
    expect(result.code, result.err).toBe(EXIT_OK);
  };
  await setup("init", "--project", "product");
  await setup(
    "project",
    "register",
    "--role",
    "maintainer",
    "--harness",
    "codex",
    "--native-id",
    TECH,
  );
  await setup(
    "task",
    "propose",
    "task-0001",
    "--owner",
    "maintainer",
    "--title",
    "Verify CLI",
    "--description",
    "Run a focused verification.",
  );
  await setup("task", "approve", "task-0001", "--approval", "chat:build");
  await setup("task", "start", "task-0001");

  const path = join(base, "task-output.log");
  writeFileSync(path, "verification log\n");
  const result = parsed<{ artifact: unknown }>(
    await run(
      "artifact",
      "track",
      "--path",
      path,
      "--task",
      "task-0001",
      "--purpose",
      PURPOSE,
      "--expires",
      EXPIRY,
    ),
  );
  expect(result).toMatchObject({
    artifact: {
      closed: null,
      owner: "maintainer",
      path,
      subject: { kind: "task", ref: "task-0001" },
    },
    duplicate: false,
    schema: 1,
  });
  expect(parsed(await run("artifact", "list"))).toEqual({
    artifacts: [result.artifact],
    orphans: [],
    released: [],
    schema: 1,
    unavailable: [],
  });
});
