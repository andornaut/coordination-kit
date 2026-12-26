// The senders of the messages that wait for a session, read in a child process of this CLI. Reading
// the journal takes a lot of memory that a process does not give back, and a wake server runs as
// long as its session.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { withoutServerState } from "../../adapters/shared/replacement.ts";
import { EXIT_OK, type Io } from "../../core/cli/io.ts";
import type { SessionRecord } from "../../registry/schema.ts";
import { storeWaiting } from "../../store/messages/service.ts";
import { parseOptions } from "../args.ts";
import { storeContext } from "../store/context.ts";

/** The internal command the child runs. It is in no command table, help or reference. */
export const WAITING_SENDERS = "waiting-senders";

const TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;

export type WaitingSession = Pick<SessionRecord, "address" | "name">;

/** The child's side: print the sender of each message that waits for SESSION of ADDRESS. */
export async function waitingSenders(io: Io, root: string, args: string[]): Promise<number> {
  const { positionals } = parseOptions({}, args, ["ADDRESS", "SESSION"]);
  const [address, name] = positionals as [string, string];
  io.out(`${JSON.stringify(await storeWaiting(storeContext(io, root), { address, name }))}\n`);
  return EXIT_OK;
}

/** Ask a child of the CLI at `io.entry`; any failure rejects. `signal` ends the child. */
export async function askWaitingSenders(
  io: Io,
  root: string,
  { address, name }: WaitingSession,
  signal: AbortSignal,
): Promise<readonly string[]> {
  if (io.entry === undefined) {
    throw new Error("no CLI to run");
  }
  const asked = promisify(execFile)(
    process.execPath,
    [io.entry, "--root", root, WAITING_SENDERS, address, name],
    {
      cwd: root,
      env: withoutServerState(io.env),
      maxBuffer: MAX_OUTPUT_BYTES,
      signal,
      timeout: TIMEOUT_MS,
    },
  );
  asked.child.stdin?.end();
  const senders: unknown = JSON.parse((await asked).stdout);
  if (!Array.isArray(senders) || !senders.every((sender) => typeof sender === "string")) {
    throw new Error("the child did not print a list of senders");
  }
  return senders;
}
