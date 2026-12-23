// The text form of `status`: the scope, whether wakes are paused, then the pending questions,
// unread messages and any stale wake servers, in the shape of `question list` and `msg inbox`.
import { senderName } from "../core/address.ts";
import { counted, oneLine, textOf } from "../core/cli/text.ts";
import type { StatusReport } from "../status/collect.ts";
import { questionLines } from "./store/questionText.ts";

/** The wake of an unread message; nothing when none is recorded, as after a send for later. */
function wakeText({ outcome, reason }: StatusReport["unread"][number]["wake"]): string {
  if (outcome === "accepted") {
    return ", woken";
  }
  return outcome === "unknown"
    ? ""
    : `, wake ${outcome}${reason === null ? "" : ` (${oneLine(reason)})`}`;
}

/** The questions and messages of a store that was read. */
function storeLines({ pendingQuestions, unread }: StatusReport): string[] {
  return [
    counted(pendingQuestions.length, "pending question"),
    ...pendingQuestions.flatMap(questionLines),
    counted(unread.length, "unread message"),
    ...unread.map(
      (message) =>
        `- ${message.id} from ${senderName(message)} to ${message.session ?? message.to}${wakeText(message.wake)}`,
    ),
  ];
}

export function statusText(report: StatusReport): string {
  const { staleServers, store } = report;
  return textOf([
    `Status of ${report.filters.addresses.join(", ") || "every app"}`,
    ...(report.wakes.paused ? ["Wakes are paused"] : []),
    ...(store.status === "unavailable"
      ? [`Store unavailable (${store.reason}): questions and messages were not read`]
      : storeLines(report)),
    ...(staleServers.length === 0 ? [] : [counted(staleServers.length, "stale wake server")]),
    ...staleServers.map(
      ({ at, session }) => `- ${session} ${at}: reconnect its wake server (/mcp) or restart it.`,
    ),
  ]);
}
