// Internal command port. The process entry point supplies no lease or activation flags.
import { EXIT_INVALID, type Io } from "../../core/cli/io.ts";
import type { StoreGeneration } from "../../store/context.ts";
import {
  type CutoverLease,
  type CutoverRequest,
  openRoleContinuation,
} from "../../store/roleCutover.ts";
import { ensure } from "../../store/types.ts";
import { refusalCode, systemClock } from "../args.ts";
import type { Command } from "../spec.ts";

export interface SelectedAccess {
  readonly lease: CutoverLease;
  readonly request: CutoverRequest;
}

const READS = new Set<Command>([
  "decision list",
  "hold list",
  "question list",
  "msg status",
  "msg inbox",
  "inbox",
]);
const GENERATION = Symbol("store generation");
type ReaderIo = Io & { readonly [GENERATION]?: StoreGeneration };
export function selectedGeneration(io: ReaderIo) {
  return io[GENERATION];
}

export async function withCommandGeneration(
  io: Io,
  access: SelectedAccess | undefined,
  root: string,
  command: Command,
  run: (io: Io) => number | Promise<number>,
) {
  if (!access) {
    return run(io);
  }
  try {
    ensure(READS.has(command), "cutover-command-unsupported");
    ensure(!io.inheritedWorkspaceRoot && root === access.request.root, "cutover-root");
    const view = openRoleContinuation(
      { clock: systemClock, env: io.env },
      access.lease,
      access.request,
      "inspect",
    );
    try {
      const scoped: ReaderIo = {
        ...io,
        [GENERATION]: view,
        out: (text) => view.publish(() => io.out(text)),
      };
      return await run(scoped);
    } finally {
      view.store.close();
    }
  } catch (error) {
    io.err(`coordination-kit: ${refusalCode(error, "cutover-reader-unavailable")}\n`);
    return EXIT_INVALID;
  }
}
