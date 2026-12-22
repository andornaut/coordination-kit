// The text forms of the `msg` verbs.
import { ELSEWHERE, RESERVED_CREWS } from "../../core/address.ts";
import { shellWord } from "../../core/cli/command.ts";
import { counted, indented, textOf } from "../../core/cli/text.ts";
import type {
  CloseOutput,
  InboxOutput,
  storeHistory,
  storeSend,
} from "../../store/messages/service.ts";
import type { MessageView, MessageWakeView } from "../../store/types.ts";

type Sender = Pick<MessageView, "from" | "fromRoot">;

/** A session elsewhere whose crew is unknown. */
const unknown = ({ from }: Sender) => from === ELSEWHERE;

/** The sender: a crew of this root, or a crew or unknown session of another workspace. */
function sender(message: Sender): string {
  const name = unknown(message) ? "unknown session" : message.from;
  return message.fromRoot === null ? name : `${name} in ${message.fromRoot}`;
}

/**
 * The command that answers a message; CREW for an unknown session of another workspace. A reserved
 * sender and a declared one of this root, such as a delivery runner, may have no crew to answer.
 */
function reply({
  from,
  fromRoot,
  senderVerification,
}: Pick<MessageView, "from" | "fromRoot" | "senderVerification">): string[] {
  if (fromRoot === null) {
    return senderVerification === "verified" && !RESERVED_CREWS.includes(from)
      ? [`Reply: msg send --to ${from} --body TEXT`]
      : [];
  }
  const to = from === ELSEWHERE ? "CREW" : from;
  return [`Reply: msg send --workspace ${shellWord(fromRoot)} --to ${to} --body TEXT`];
}

function messageLines(message: MessageView, position: string | null): string[] {
  const links = message.links.map(({ kind, ref }) => `${kind}:${ref}`);
  return [
    "",
    `Message${position === null ? "" : ` ${position}`}${message.fyi ? ", for information only" : ""}${
      message.state === "closed" ? ", closed" : ""
    }`,
    `ID: ${message.id}`,
    message.fromRoot === null && !unknown(message)
      ? `From: ${message.from} (${message.senderVerification})`
      : `From: ${sender(message)}`,
    ...reply(message),
    `Sent: ${message.createdAt}`,
    ...(message.item === null ? [] : [`Item: ${message.item}`]),
    ...(links.length === 0 ? [] : [`Links: ${links.join(", ")}`]),
    "Body:",
    ...indented(message.body!),
  ];
}

/** The command that follows the listing: taking what `--peek` left, else closing what is handled. */
function nextLines(messages: readonly MessageView[]): string[] {
  if (messages.some(({ state }) => state === "sent")) {
    return ["", "Next: msg inbox, to take the messages"];
  }
  const handle = messages.filter(({ fyi }) => !fyi);
  return handle.length === 0
    ? []
    : ["", `Next, once handled: msg close ${handle.length === 1 ? handle[0]!.id : "ID [ID...]"}`];
}

export function inboxText({ crew, messages, others, session }: InboxOutput): string {
  const count = messages.length;
  const lines = [
    `${counted(count, "message")} for ${session} of ${crew}`,
    ...messages.flatMap((message, at) => messageLines(message, `${at + 1} of ${count}`)),
  ];
  if (others.length > 0) {
    lines.push("", "Other open messages of the crew:");
    for (const other of others) {
      const { fyi, id, session, takenBy } = other;
      const holder =
        takenBy !== null
          ? `taken by ${takenBy}`
          : session !== null
            ? `for ${session}`
            : "not taken";
      lines.push(`${id} from ${sender(other)}, ${holder}${fyi ? ", for information only" : ""}`);
    }
  }
  lines.push(...nextLines(messages));
  return textOf(lines);
}

/** Who has the message, or how its recipient gets it. */
function deliveryLine(message: MessageView, wake: string): string {
  const { fyi, session, state, takenBy, to } = message;
  const recipient = session ?? to;
  if (state === "closed") {
    return "closed";
  }
  if (state === "taken") {
    return `taken by ${takenBy}`;
  }
  if (fyi) {
    return `for information only; ${recipient} sees it at its next inbox check`;
  }
  switch (wake) {
    case "accepted":
      return `woke ${recipient}`;
    case "coalesced":
      return `${recipient} is already woken for its inbox`;
    default:
      return `${recipient} sees it at its next inbox check`;
  }
}

export function sendText({
  duplicate,
  message,
  wake,
}: Awaited<ReturnType<typeof storeSend>>): string {
  const { id, item, session, to } = message;
  const recipient = `${session === null ? to : `${session} of ${to}`}${item === null ? "" : `, for ${item}`}`;
  return textOf([
    `${duplicate ? "Already sent" : "Sent"} message ${id} to ${recipient}`,
    `Delivery: ${deliveryLine(message, wake.status)}`,
  ]);
}

/** One message with its body, its state and the outcome of its wake. */
export function showText({
  message,
  wake,
}: {
  readonly message: MessageView;
  readonly wake: MessageWakeView;
}): string {
  const lines = messageLines(message, null).slice(1);
  const { outcome, reason } = wake;
  lines.splice(
    lines.indexOf("Body:"),
    0,
    `State: ${deliveryLine(message, outcome)}`,
    // Without evidence of a wake there is nothing to report.
    ...(outcome === "unknown" ? [] : [`Wake: ${outcome}${reason === null ? "" : ` (${reason})`}`]),
  );
  return textOf(lines);
}

export function closeText(result: CloseOutput): string {
  return ("results" in result ? result.results : [result])
    .map(({ duplicate, message }) => `${duplicate ? "Already closed" : "Closed"} ${message.id}\n`)
    .join("");
}

/** One line per event: what happened to which messages, and who did it. */
export function historyText({ events }: Awaited<ReturnType<typeof storeHistory>>): string {
  return textOf([
    counted(events.length, "event"),
    ...events.map(({ actor, at, detail, kind }) => {
      switch (kind) {
        case "msg.sent":
          return `- ${at} ${detail.from} sent ${detail.id} to ${detail.session ?? detail.to}`;
        case "msg.taken":
          return `- ${at} ${detail.session} took ${(detail.messages as string[]).join(", ")}`;
        default:
          return `- ${at} ${actor.crew} closed ${detail.id}`;
      }
    }),
  ]);
}
