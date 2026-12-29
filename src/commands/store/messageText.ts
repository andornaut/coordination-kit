// The text forms of the `msg` verbs.
import { existsSync } from "node:fs";
import { join } from "node:path";

import {
  ELSEWHERE,
  isOneOff,
  RESERVED_ADDRESSES,
  senderName,
  sessionArgs,
  sessionLabel,
  splitAddress,
} from "../../core/address.ts";
import { shellWord } from "../../core/cli/command.ts";
import { counted, indented, textOf, titled } from "../../core/cli/text.ts";
import { workspaceWith } from "../../core/configuration/findWorkspace.ts";
import { CONFIG_FILE_NAME } from "../../core/configuration/layout.ts";
import type {
  CloseOutput,
  MessageListOutput,
  storeHistory,
  storeSend,
} from "../../store/messages/service.ts";
import { SESSION_NOT_RUNNING } from "../../store/messages/wake.ts";
import type { MessageView, MessageWakeView } from "../../store/types.ts";
import type { Asked } from "../args.ts";
import { type SessionLookup, shownSession } from "../sessionLookup.ts";

type Sender = Pick<MessageView, "from" | "fromRoot" | "fromSession">;

/** A session without a known role, so without an address to answer. */
const unknown = ({ from }: Sender) => from === ELSEWHERE;

/** The sender as `senderName` names it, with the harness of a session that its root still has. */
function sender({ from, fromRoot, fromSession }: Sender, find: SessionLookup): string {
  const session = fromSession === null ? undefined : find(fromSession, fromRoot);
  return senderName({ from: session === undefined ? from : sessionLabel(session), fromRoot });
}

/** Whom a message is for: one session, else the role. */
const recipientOf = ({ session, to }: Pick<MessageView, "session" | "to">, find: SessionLookup) =>
  session === null ? to : shownSession(find, session);

/** Whether an address of `project` finds the workspace that was at `root` by itself, also after it moved. */
function reaches(root: string, project: string): boolean {
  try {
    const found = workspaceWith(project);
    return found === root || (found !== null && !existsSync(join(root, CONFIG_FILE_NAME)));
  } catch {
    return false;
  }
}

/**
 * The command that answers a message: to the session that sent it, else to its role. A session
 * without a known role has no address. A reserved sender and a declared one of this root, such as a
 * delivery runner, may have no role to answer.
 */
function reply(
  message: Sender & Pick<MessageView, "senderVerification">,
  find: SessionLookup,
): string[] {
  if (unknown(message)) {
    return [];
  }
  const { from, fromRoot, fromSession, senderVerification } = message;
  const session = fromSession === null ? undefined : find(fromSession, fromRoot);
  const to = `--to ${session === undefined ? from : sessionArgs(session)}`;
  if (fromRoot === null) {
    return senderVerification === "verified" && !RESERVED_ADDRESSES.includes(from)
      ? [`Reply: msg send ${to} --body TEXT`]
      : [];
  }
  const found = reaches(fromRoot, splitAddress(from).project);
  return [
    `Reply${found ? "" : `, with --workspace ${shellWord(fromRoot)}`}: msg send ${to} --body TEXT`,
  ];
}

function messageLines(
  message: MessageView,
  position: string | null,
  find: SessionLookup,
): string[] {
  const links = message.links.map(({ kind, ref }) => `${kind}:${ref}`);
  return [
    "",
    `Message${position === null ? "" : ` ${position}`}${message.fyi ? ", for information only" : ""}${
      message.state === "closed" ? ", closed" : ""
    }`,
    `ID: ${message.id}`,
    message.fromRoot === null && !unknown(message)
      ? `From: ${sender(message, find)}, ${message.senderVerification}`
      : `From: ${sender(message, find)}`,
    ...reply(message, find),
    // A listing names the session that it is for.
    ...(position === null ? [`To: ${recipientOf(message, find)}`] : []),
    `Sent: ${message.createdAt}`,
    ...(message.item === null ? [] : [`Item: ${message.item}`]),
    ...(links.length === 0 ? [] : [`Links: ${links.join(", ")}`]),
    "Body:",
    ...indented(message.body!),
  ];
}

/**
 * The command that follows the listing: taking what `--peek` left, else closing what is handled.
 */
function nextLines(messages: readonly MessageView[]): string[] {
  if (messages.some(({ state }) => state === "sent")) {
    return ["", "Next: msg list, to take the messages"];
  }
  const handle = messages.filter(({ fyi }) => !fyi);
  return handle.length === 0
    ? []
    : ["", `Next, once handled: msg close ${handle.length === 1 ? handle[0]!.id : "ID [ID...]"}`];
}

export function messageListText(
  { messages, others, session }: MessageListOutput,
  find: SessionLookup,
): string {
  const count = messages.length;
  const lines = [
    `${counted(count, "message")} for ${shownSession(find, session)}`,
    ...messages.flatMap((message, at) => messageLines(message, `${at + 1} of ${count}`, find)),
  ];
  if (others.length > 0) {
    lines.push("", "Other open messages of the role:");
    for (const other of others) {
      const { fyi, id, session, takenBy } = other;
      const holder =
        takenBy !== null
          ? `taken by ${shownSession(find, takenBy)}`
          : session !== null
            ? `for ${shownSession(find, session)}`
            : "not taken";
      lines.push(
        `${id} from ${sender(other, find)}, ${holder}${fyi ? ", for information only" : ""}`,
      );
    }
  }
  lines.push(...nextLines(messages));
  return textOf(lines);
}

/** Why the wake service woke nobody, by the reason of the refused wake. */
const SERVICE_FAILURES: Readonly<Record<string, string>> = {
  "wake-service-incompatible": "The wake service does not fit this version of the kit",
  "wake-service-unreachable": "No wake service answers",
};

/** Who has the message, or how its recipient gets it. */
function deliveryLine(
  message: MessageView,
  wake: string,
  reason: string | null,
  find: SessionLookup,
): string {
  const { fyi, session, state, takenBy, to } = message;
  const recipient = recipientOf(message, find);
  if (state === "closed") {
    return "closed";
  }
  if (state === "taken") {
    return `taken by ${shownSession(find, takenBy!)}`;
  }
  if (reason === SESSION_NOT_RUNNING) {
    return session === null
      ? `waits, because no session of ${to} runs or has connected yet; the next one that does sees it`
      : `waits, because ${recipient} does not run or has not connected yet; it sees it once it does`;
  }
  if (fyi) {
    return `for information only; ${recipient} sees it when it next reads its messages`;
  }
  if (reason !== null && reason in SERVICE_FAILURES) {
    return `the wake service was not reached at the send; ${recipient} is woken once the service runs`;
  }
  switch (wake) {
    case "accepted":
      return `woke ${recipient}`;
    case "coalesced":
      return `${recipient} is already woken for its messages`;
    default:
      return `${recipient} sees it when it next reads its messages`;
  }
}

/** The line that says that the wake service woke nobody, and what to do; nothing otherwise. */
function serviceLines({ reason }: MessageWakeView): string[] {
  const failure = reason === null ? undefined : SERVICE_FAILURES[reason];
  return failure === undefined
    ? []
    : [`${failure}, so nobody was woken. Next: service show, which says what to do`];
}

export function sendText(
  { duplicate, message, wake }: Awaited<ReturnType<typeof storeSend>>,
  find: SessionLookup,
): string {
  const { id, item } = message;
  const recipient = `${recipientOf(message, find)}${item === null ? "" : `, for ${item}`}`;
  // The status can be the wake of another message to the same address.
  const outcome = wake.evidence.outcome === "refused" ? "refused" : wake.status;
  return textOf([
    `${duplicate ? "Already sent" : "Sent"} message ${id} to ${recipient}`,
    `Delivery: ${deliveryLine(message, outcome, wake.evidence.reason, find)}`,
    ...serviceLines(wake.evidence),
    ...(unknown(message)
      ? [
          "No one can reply, because this session has no known role; session join ADDRESS gives it one",
        ]
      : []),
  ]);
}

/** One message with its body, its state and the outcome of its wake. */
export function showText(
  { message, wake }: { readonly message: MessageView; readonly wake: MessageWakeView },
  find: SessionLookup,
): string {
  const lines = messageLines(message, null, find).slice(1);
  const { outcome, reason } = wake;
  // Without evidence of a wake there is nothing to report, nor of a failed one that no longer matters.
  const past = message.state !== "sent" && (outcome === "refused" || outcome === "failed");
  lines.splice(
    lines.indexOf("Body:"),
    0,
    `State: ${deliveryLine(message, outcome, reason, find)}`,
    ...(outcome === "unknown" || past
      ? []
      : [`Wake: ${outcome}${reason === null ? "" : ` (${reason})`}`]),
  );
  return textOf(lines);
}

export function closeText(result: CloseOutput, find: SessionLookup): string {
  return ("results" in result ? result.results : [result])
    .map(
      ({ duplicate, message }) =>
        `${duplicate ? "Already closed" : "Closed"} message ${message.id} to ${recipientOf(message, find)}\n`,
    )
    .join("");
}

type HistoryDetail = Awaited<ReturnType<typeof storeHistory>>["events"][number]["detail"];

/**
 * The session with the key NAME, or the address when there is no name. The address also names a one-off
 * session that ended, which was alone there.
 */
function eventSession(
  find: SessionLookup,
  name: unknown,
  address: unknown,
  root: string | null = null,
): string {
  return typeof name !== "string" || (isOneOff(String(address)) && find(name, root) === undefined)
    ? String(address)
    : shownSession(find, name, root);
}

/** Who sent a message, from its event: the session, else the role, with the root of one elsewhere. */
function historySender(
  { bySession, from, fromAddress, fromRoot, fromSession }: HistoryDetail,
  find: SessionLookup,
): string {
  const root = (fromRoot as string | undefined) ?? null;
  return senderName({
    from: eventSession(find, bySession ?? fromSession, fromAddress ?? from, root),
    fromRoot: root,
  });
}

/**
 * One line per event: what happened to which messages, and who did it. The first line says how many
 * older events the limit left out.
 */
export function historyText(
  { events, omitted }: Awaited<ReturnType<typeof storeHistory>>,
  find: SessionLookup,
  { about }: Asked,
): string {
  const older = omitted === 0 ? "" : `, ${omitted} older not shown: raise --limit`;
  return textOf([
    `${titled(counted(events.length, "event"), about)}${older}`,
    ...events.map(({ actor, at, detail, kind }) => {
      switch (kind) {
        case "msg.sent": {
          const to = eventSession(find, detail.session, detail.to);
          return `- ${at} ${historySender(detail, find)} sent ${detail.id} to ${to}`;
        }
        case "msg.taken": {
          const taker = eventSession(find, detail.session, detail.address);
          return `- ${at} ${taker} took ${(detail.messages as string[]).join(", ")}`;
        }
        default:
          return `- ${at} ${eventSession(find, detail.bySession, actor.address)} closed ${detail.id}`;
      }
    }),
  ]);
}
