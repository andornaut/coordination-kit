// Internal command port. The process entry point supplies no lease or activation flags.
import { EXIT_INVALID, type Io } from "../../core/cli/io.ts";
import type { StoreGeneration } from "../../store/context.ts";
import { messageStatus } from "../../store/messages/messages.ts";
import {
  firstMessageWake,
  messageWake,
  unreadMessages,
} from "../../store/messages/wakeEvidence.ts";
import {
  type CutoverLease,
  type CutoverRequest,
  openRoleContinuation,
} from "../../store/roleCutover.ts";
import { ensure, type MessageWakeView, UNBOUND_MESSAGE_SENDER } from "../../store/types.ts";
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
  "inbox",
]);
const GENERATION = Symbol("store generation");
type ReaderIo = Io & { readonly [GENERATION]?: StoreGeneration };
export function selectedGeneration(io: ReaderIo) {
  return io[GENERATION];
}
export function selectedReader(io: ReaderIo) {
  const view = selectedGeneration(io);
  if (!view) {
    return undefined;
  }
  const { identity, store } = view;
  const { publicName } = identity;
  const nullable = (role: string | null) => (role === null ? null : publicName(role));
  const sender = (role: string) => (role === UNBOUND_MESSAGE_SENDER ? role : publicName(role));
  function wake(value: Omit<MessageWakeView, "nextAction">) {
    const { blocker } = value;
    return { ...value, blocker: blocker && { ...blocker, owner: nullable(blocker.owner) } };
  }
  return {
    peek() {
      const actor = identity.caller(io.env);
      const unread = unreadMessages(store, actor.storedRole).map((row) => ({
        ...row,
        from: sender(row.from),
        to: publicName(row.to),
        wake: wake(row.wake),
      }));
      return { count: unread.length, role: actor.publicName, schema: 1, unread };
    },
    status(id: string) {
      const message = messageStatus(store, id);
      const first = firstMessageWake(store, id, message.to);
      const { retention, transfer } = message;
      return {
        firstWake: first && wake(first),
        message: {
          ...message,
          from: sender(message.from),
          retention: retention && { ...retention, owner: publicName(retention.owner) },
          to: publicName(message.to),
          ...(transfer ? { transfer: { ...transfer, owner: publicName(transfer.owner) } } : {}),
        },
        schema: 1,
        wake: wake(messageWake(store, id, message.to, message.state)),
      };
    },
  };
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
