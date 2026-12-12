// Internal command port. The process entry point supplies no lease or activation flags.
import { EXIT_INVALID, type Handler, type Io } from "../../core/cli/io.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import type { HoldState, HoldView } from "../../store/decisions/policyHolds.ts";
import {
  listDecisions,
  listHolds,
  listQuestions,
  type QuestionState,
} from "../../store/decisions/questions.ts";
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
const READER = Symbol("selected reader");
export type ReaderIo = Io & { readonly [READER]?: ReturnType<typeof selectedReads> };
export function selectedReader(io: ReaderIo) {
  return io[READER];
}

function selectedReads(
  io: Io,
  root: string,
  { identity, store }: ReturnType<typeof openRoleContinuation>,
) {
  const layout = loadLayout(root);
  const { publicName, storedRole } = identity;
  const roleFilter = (role?: string) => (role === undefined ? {} : { role: storedRole(role) });
  const nullable = (role: string | null) => (role === null ? null : publicName(role));
  const sender = (role: string) => (role === UNBOUND_MESSAGE_SENDER ? role : publicName(role));
  const by = (role: string) => (role === "user" ? role : publicName(role));
  function hold(value: HoldView) {
    const role = nullable(value.role);
    const policy = value.policy;
    if (!policy) {
      return { ...value, role };
    }
    const target =
      policy.target.kind === "role"
        ? { ...policy.target, role: publicName(policy.target.role) }
        : policy.target;
    return {
      ...value,
      policy: { ...policy, issuer: nullable(policy.issuer), target },
      role,
      scope: target.kind === "role" ? `role:${target.role}` : value.scope,
    };
  }
  function wake(value: Omit<MessageWakeView, "nextAction">) {
    const { blocker } = value;
    return { ...value, blocker: blocker && { ...blocker, owner: nullable(blocker.owner) } };
  }
  return {
    decisions(role?: string, work?: string) {
      const decisions = listDecisions(store, {
        ...roleFilter(role),
        ...(work ? { work } : {}),
      }).map((row) => ({ ...row, by: by(row.by), role: publicName(row.role) }));
      return { decisions, schema: 1 };
    },
    holds(role?: string, states?: readonly HoldState[]) {
      return {
        holds: listHolds(store, { ...roleFilter(role), ...(states ? { states } : {}) }, layout).map(
          hold,
        ),
        schema: 1,
      };
    },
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
    questions(role?: string, states?: readonly QuestionState[]) {
      const questions = listQuestions(store, {
        ...roleFilter(role),
        ...(states ? { states } : {}),
      }).map((row) => ({
        ...row,
        role: publicName(row.role),
        ...(row.answer ? { answer: { ...row.answer, by: by(row.answer.by) } } : {}),
      }));
      return { questions, schema: 1 };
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

export async function selectedCommand(
  io: Io,
  access: SelectedAccess,
  handler: Handler,
  root: string,
  command: Command,
  args: string[],
) {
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
        [READER]: selectedReads(io, root, view),
        out: (text) => view.publish(() => io.out(text)),
      };
      return await handler(scoped, root, args);
    } finally {
      view.store.close();
    }
  } catch (error) {
    io.err(`coordination-kit: ${refusalCode(error, "cutover-reader-unavailable")}\n`);
    return EXIT_INVALID;
  }
}
