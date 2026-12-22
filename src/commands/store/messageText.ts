// The text forms of `msg inbox` and `msg close`, which agents read by default, and of `msg show`.
import { ELSEWHERE, RESERVED_CREWS } from "../../core/address.ts";
import { shellWord } from "../../core/cli/command.ts";
import type { CloseOutput, InboxOutput } from "../../store/messages/service.ts";
import type { MessageView, MessageWakeView } from "../../store/types.ts";

const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/u;

/**
 * The whole body with each line indented and other control characters escaped. Only the frame
 * prints unindented lines, so a body cannot imitate another message.
 */
function indented(body: string): string[] {
  return body
    .replace(/\r?\n$/u, "")
    .split(LINE_BREAK)
    .map((line) => {
      const printable = line.replace(
        /(?!\t)\p{Cc}/gu,
        (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`,
      );
      return `    ${printable}`;
    });
}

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
    `${count === 0 ? "No" : count} message${count === 1 ? "" : "s"} for ${session} of ${crew}`,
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
  return `${lines.join("\n")}\n`;
}

/** One message with its body and the state of its wake. */
export function showText({
  message,
  wake,
}: {
  readonly message: MessageView;
  readonly wake: MessageWakeView;
}): string {
  const lines = messageLines(message, null).slice(1);
  lines.splice(lines.indexOf("Body:"), 0, `State: ${message.state}`, `Wake: ${wake.outcome}`);
  return `${lines.join("\n")}\n`;
}

export function closeText(result: CloseOutput): string {
  return ("results" in result ? result.results : [result])
    .map(({ duplicate, message }) => `${duplicate ? "Already closed" : "Closed"} ${message.id}\n`)
    .join("");
}
