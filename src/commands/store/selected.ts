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

export interface SelectedAccess {
  readonly lease: CutoverLease;
  readonly request: CutoverRequest;
}

const READS = new Set<string>([
  "--version",
  "decision list",
  "hold list",
  "question list",
  "review show",
  "msg status",
  "msg inbox",
  "status",
  "work check",
  "work history",
  "work report",
  "work show",
]);
const GENERATION = Symbol("store generation");
type ReaderIo = Io & { readonly [GENERATION]?: StoreGeneration };
export function selectedGeneration(io: ReaderIo) {
  return io[GENERATION];
}

export function generationIo(io: Io, view: StoreGeneration): ReaderIo {
  return {
    ...io,
    [GENERATION]: view,
    out: (text) => view.publish(() => io.out(text)),
  };
}

export async function withCommandGeneration(
  io: Io,
  access: SelectedAccess | undefined,
  root: string,
  command: string,
  args: readonly string[],
  run: (io: Io) => number | Promise<number>,
) {
  if (!access) {
    return run(io);
  }
  try {
    ensure(
      READS.has(command) && (command !== "msg inbox" || args.includes("--peek")),
      "cutover-command-unsupported",
    );
    const coordinator = command.startsWith("work ") ? io.coordinatorRoot : root;
    ensure(!io.inheritedWorkspaceRoot && coordinator === access.request.root, "cutover-root");
    const view = openRoleContinuation(
      { clock: systemClock, env: io.env },
      access.lease,
      access.request,
      "inspect",
    );
    try {
      return await run(generationIo(io, view));
    } finally {
      view.store.close();
    }
  } catch (error) {
    io.err(`coordination-kit: ${refusalCode(error, "cutover-reader-unavailable")}\n`);
    return EXIT_INVALID;
  }
}
