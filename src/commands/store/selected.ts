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
  readonly native?: StoreGeneration["native"];
  readonly successor?: (view: StoreGeneration) => void;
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
  "inbox",
]);
const WRITES = new Set([
  "session start",
  "handoff open",
  "handoff ready",
  "handoff state",
  "handoff active",
  "harness select",
  "inbox",
  "msg inbox",
  "msg retain",
  "msg done",
  "msg transfer",
  "msg decide",
  "msg send",
  "events ingest",
  "review deliver",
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
    const write = access.successor !== undefined && WRITES.has(command) && !args.includes("--peek");
    ensure(
      READS.has(command) || write || (access.successor !== undefined && command === "handoff show"),
      "cutover-command-unsupported",
    );
    if (command === "msg send") {
      ensure(
        access.native?.recipient?.harness === "codex" && access.native.connect,
        "native-recipient",
      );
    }
    if (command === "msg decide") {
      ensure(access.native?.caller, "native-caller");
    }
    ensure(!io.inheritedWorkspaceRoot && root === access.request.root, "cutover-root");
    const view = openRoleContinuation(
      { clock: systemClock, env: io.env },
      access.lease,
      access.request,
      write ? "command" : "inspect",
    );
    try {
      access.successor?.(view);
      access.native?.verify(view);
      return await run(generationIo(io, access.native ? { ...view, native: access.native } : view));
    } finally {
      view.store.close();
    }
  } catch (error) {
    io.err(`coordination-kit: ${refusalCode(error, "cutover-reader-unavailable")}\n`);
    return EXIT_INVALID;
  }
}
