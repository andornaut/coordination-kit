import assert from "node:assert/strict";

import { test } from "vitest";

import { parseCommand, UsageError } from "./command-line.ts";
import { runHandoffOpen } from "./handoff-open.ts";
import { Refusal } from "./refusal.ts";
import { coordinationKit, handoffShow, roleEntry } from "./testing/coordination-kit.ts";
import type { CkPort, Env, ProcessResult } from "./types.ts";

const root = process.cwd();
const request = (...args: string[]) => parseCommand(["handoff-open", "--root", root, ...args]);

function fixture(result: ProcessResult) {
  const kit = coordinationKit({
    revision: 1,
    roles: [
      roleEntry("ada/tech", { app: "ada", role: "tech", harness: "claude" }),
      roleEntry("ada/art", { app: "ada", role: "art", harness: "claude" }),
      roleEntry("kit", { harness: "claude" }),
    ],
  });
  const calls: { args: string[]; env: Env | undefined }[] = [];
  const ck: CkPort = (root, args, env) => {
    calls.push({ args, env });
    return args[0] === "handoff" ? result : kit(root, args, env);
  };
  const output: string[] = [];
  const ports = {
    ck,
    env: { CODEX_THREAD_ID: "unbound-target", CLAUDE_CODE_SESSION_ID: "source" },
    output: (value: string) => output.push(value),
    readFile: () => '{"schema":6}',
  };
  return { calls, output, ports };
}

const receipt = {
  ...(handoffShow("ho-1", {
    state: "preparing",
    roles: ["ada/art", "ada/tech"],
    to: "codex",
  }) as Record<string, unknown>),
  duplicate: false,
};

test("a target pull opens only the named exact roles via the workspace operator port", () => {
  const { calls, output, ports } = fixture({
    status: 0,
    stdout: JSON.stringify(receipt),
    stderr: "",
  });
  assert.equal(runHandoffOpen(ports, request("--harness", "codex", "ada", "ada/art")), 0);
  assert.deepEqual(calls, [
    { args: ["role", "list"], env: {} },
    { args: ["handoff", "open", "--harness", "codex", "ada/art", "ada/tech"], env: {} },
  ]);
  assert.deepEqual(output, [JSON.stringify(receipt)]);
});

test("the internal opener requires an explicit scope and a valid harness", () => {
  for (const args of [
    ["--harness", "codex"],
    ["--harness", "claude", "--all"],
    ["ada"],
    ["--harness", "unknown", "ada"],
  ]) {
    assert.throws(() => request(...args), UsageError);
  }
});

test("an unknown address never opens a partial or implicit all-role handoff", () => {
  const { calls, output, ports } = fixture({ status: 0, stdout: "", stderr: "" });
  assert.throws(() => runHandoffOpen(ports, request("--harness", "claude", "ada", "missing")), {
    code: "unknown-address",
  });
  assert.deepEqual(
    calls.map(({ args }) => args),
    [["role", "list"]],
  );
  assert.deepEqual(output, []);
});

test("the CK conflict and caller refusals survive without retry or mutation outside CK", () => {
  for (const code of ["handoff-conflict", "already-on-target", "caller-unbound"]) {
    const { calls, output, ports } = fixture({
      status: 3,
      stdout: "",
      stderr: JSON.stringify({ error: code, reason: "reason" }),
    });
    assert.throws(
      () => runHandoffOpen(ports, request("--harness", "codex", "ada")),
      (error) =>
        error instanceof Refusal && error.code === code && error.detail.reason === "reason",
    );
    assert.equal(calls.length, 2);
    assert.deepEqual(output, []);
  }
});

test("a receipt naming a different role scope is rejected", () => {
  const { output, ports } = fixture({ status: 0, stdout: JSON.stringify(receipt), stderr: "" });
  assert.throws(
    () => runHandoffOpen(ports, request("--harness", "codex", "kit")),
    /did not confirm the exact handoff scope/,
  );
  assert.deepEqual(output, []);
});
