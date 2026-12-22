// The text forms of `msg inbox` and `msg close`, which agents read by default.
import type { CloseOutput, InboxOutput } from "../../store/messages/service.ts";
import type { MessageView } from "../../store/types.ts";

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

function messageLines(message: MessageView, position: string): string[] {
  const linked = message.links.filter(({ kind }) => kind === "work").map(({ ref }) => ref);
  const work = [...new Set([...(message.item === null ? [] : [message.item]), ...linked])];
  return [
    "",
    `Message ${position}${message.fyi ? ", for information only" : ""}${
      message.state === "closed" ? ", closed" : ""
    }`,
    `ID: ${message.id}`,
    `From: ${message.from} (${message.senderVerification})`,
    `Sent: ${message.createdAt}`,
    ...(work.length === 0 ? [] : [`Work: ${work.join(", ")}`]),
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
    for (const { from, fyi, id, session, takenBy } of others) {
      const holder =
        takenBy !== null
          ? `taken by ${takenBy}`
          : session !== null
            ? `for ${session}`
            : "not taken";
      lines.push(`${id} from ${from}, ${holder}${fyi ? ", for information only" : ""}`);
    }
  }
  lines.push(...nextLines(messages));
  return `${lines.join("\n")}\n`;
}

export function closeText(result: CloseOutput): string {
  return ("results" in result ? result.results : [result])
    .map(({ duplicate, message }) => `${duplicate ? "Already closed" : "Closed"} ${message.id}\n`)
    .join("");
}
