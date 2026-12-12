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
  readonly successorDecision?: string;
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
  "status",
  "work check",
  "work history",
  "work report",
  "work show",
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
  "work start",
  "work evidence",
  "work block",
  "work unblock",
  "work ready",
  "work finish",
  "question open",
  "question answer",
  "question project",
  "question cancel",
  "question close-legacy",
  "hold set",
  "hold release",
  "hold policy-set",
  "hold policy-release",
]);
const GENERATION = Symbol("store generation");
const SUCCESSOR_DECISION = Symbol("successor decision");
type ReaderIo = Io & {
  readonly [GENERATION]?: StoreGeneration;
  readonly [SUCCESSOR_DECISION]?: string;
};
export function successorDecision(io: ReaderIo) {
  return io[SUCCESSOR_DECISION];
}
export function selectedGeneration(io: ReaderIo) {
  return io[GENERATION];
}

export function generationIo(io: Io, view: StoreGeneration, decision?: string): ReaderIo {
  return {
    ...io,
    [GENERATION]: view,
    ...(decision === undefined ? {} : { [SUCCESSOR_DECISION]: decision }),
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
    const peek = (command === "inbox" || command === "msg inbox") && args.includes("--peek");
    const write = access.successor !== undefined && WRITES.has(command) && !peek;
    ensure(
      READS.has(command) || write || (access.successor !== undefined && command === "handoff show"),
      "cutover-command-unsupported",
    );
    if (command === "msg send") {
      ensure(
        access.native?.claude ||
          (access.native?.recipient?.harness === "codex" && access.native.connect),
        "native-recipient",
      );
    }
    if (command === "msg decide") {
      ensure(access.native?.caller, "native-caller");
    }
    const coordinator = command.startsWith("work ") ? io.coordinatorRoot : root;
    ensure(!io.inheritedWorkspaceRoot && coordinator === access.request.root, "cutover-root");
    const view = openRoleContinuation(
      { clock: systemClock, env: io.env },
      access.lease,
      access.request,
      write ? "command" : "inspect",
    );
    try {
      access.successor?.(view);
      access.native?.verify(view);
      const generation = access.native
        ? {
            ...view,
            get identity() {
              return view.identity;
            },
            native: access.native,
          }
        : view;
      return await run(generationIo(io, generation, access.successorDecision));
    } finally {
      view.store.close();
    }
  } catch (error) {
    io.err(`coordination-kit: ${refusalCode(error, "cutover-reader-unavailable")}\n`);
    return EXIT_INVALID;
  }
}
