// Test scaffolding for the Claude adapter: a scratch game-coordinator, the project at `.` whose
// role receives wake failure reports, with a registry, and wake servers that count as running. Used
// only by tests.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { onTestFinished } from "vitest";

import { SOURCE_DIGEST } from "../../core/cli/version.ts";
import { type Layout, loadLayout } from "../../core/configuration/layout.ts";
import { CLAUDE_COORDINATOR, makeFixture, TEST_NOW } from "../../core/testFixtures.ts";
import { sessionNamed } from "../../registry/sessions.ts";
import { readRegistry } from "../../registry/store.ts";
import { fixtureSessions, registerSessions } from "../../registry/testRegistry.ts";
import { type WakeServerStatus, writeWakeServerStatus } from "../shared/wakeServer.ts";

export const RECIPIENT = CLAUDE_COORDINATOR;

export interface ClaudeFixture {
  readonly base: string;
  readonly layout: Layout;
}

export function claudeFixture(): ClaudeFixture {
  const { base, root } = makeFixture();
  const layout = loadLayout(root);
  registerSessions(layout, fixtureSessions());
  return { base, layout };
}

/**
 * Write the Claude transcript of `session` in the project directory `project`: a `derived-from`
 * header listing the conversations `from`, each left `via`, and one user line; without `from`, an
 * empty record.
 */
export function writeTranscript(
  project: string,
  session: string,
  from: readonly string[] = [],
  via = "clear",
): void {
  mkdirSync(project, { recursive: true });
  const header = {
    sessionId: session,
    sessions: from.map((id) => ({ id, type: "claude_code_session", via })),
    type: "derived-from",
    v: 1,
  };
  writeFileSync(
    join(project, `${session}.jsonl`),
    from.length === 0 ? "{}\n" : `${JSON.stringify(header)}\n${JSON.stringify({ type: "user" })}\n`,
  );
}

/**
 * Record a running wake server for the registered `session`: a sleeping `node ENTRY wake serve`
 * process, killed when the test ends. ENTRY, a script in the root by default, is written as the
 * sleeping script. `status` overrides the recorded fields.
 */
export async function runningServer(
  layout: Layout,
  session: string,
  status: Partial<WakeServerStatus> & { readonly entry?: string } = {},
): Promise<WakeServerStatus> {
  const { entry = join(layout.root, "wake-server.mjs"), ...fields } = status;
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, "setInterval(() => {}, 1000);\n");
  const child = spawn(process.execPath, [entry, "wake", "serve"], { stdio: "ignore" });
  onTestFinished(() => {
    child.kill("SIGKILL");
  });
  await new Promise((resolve) => {
    child.once("spawn", resolve);
  });
  const record = sessionNamed(readRegistry(layout), session)!;
  const written: WakeServerStatus = {
    address: record.address,
    argv: [process.execPath, entry, "wake", "serve"],
    conversation: record.conversation,
    distSha256: SOURCE_DIGEST,
    pid: child.pid!,
    schema: 4,
    session,
    startedAt: TEST_NOW,
    version: "0.0.0",
    ...fields,
  };
  writeWakeServerStatus(layout, written);
  return written;
}
