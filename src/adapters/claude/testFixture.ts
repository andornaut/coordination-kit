// Test scaffolding for the Claude adapter: a scratch game-coordinator, the project at `.` whose
// role receives wake failure reports, with a registry, and clients that count as running. Used
// only by tests.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { onTestFinished } from "vitest";

import { type Layout, loadLayout } from "../../core/configuration/layout.ts";
import { CLAUDE_COORDINATOR, makeFixture } from "../../core/testFixtures.ts";
import { sessionNamed } from "../../registry/sessions.ts";
import { readRegistry } from "../../registry/store.ts";
import { fixtureSessions, registerSessions } from "../../registry/testRegistry.ts";
import { type Connection, writeConnection } from "../shared/connection.ts";
import { processFrontend } from "../shared/process.ts";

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
 * Record that a client connects the registered `session` to the wake service: a sleeping process,
 * killed when the test ends.
 */
export async function runningClient(
  layout: Layout,
  session: string,
): Promise<{ readonly connection: Connection; readonly child: ChildProcess }> {
  const child = spawn("sleep", ["1000"], { stdio: "ignore" });
  onTestFinished(() => {
    child.kill("SIGKILL");
  });
  await new Promise((resolve) => {
    child.once("spawn", resolve);
  });
  const { address, conversation } = sessionNamed(readRegistry(layout), session)!;
  const connection: Connection = {
    address,
    client: processFrontend(child.pid!)!,
    conversation,
    id: "client",
    schema: 1,
    session,
  };
  writeConnection(layout, connection);
  return { child, connection };
}

/** What Claude records when the user archives the session, later than any launch of a test. */
export const ARCHIVE_RECORD = {
  content:
    "Remote Control disconnected — this session was ended or archived from another device or app (code 4090)",
  subtype: "informational",
  timestamp: "2099-01-01T00:00:00.000Z",
  type: "system",
};

/** Write RECORDS as the transcript of `session` in the project directory `project`. */
export function writeRecords(project: string, session: string, records: readonly object[]): void {
  mkdirSync(project, { recursive: true });
  writeFileSync(
    join(project, `${session}.jsonl`),
    records.map((record) => `${JSON.stringify(record)}\n`).join(""),
  );
}
