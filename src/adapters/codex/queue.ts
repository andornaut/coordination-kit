// Codex wakes through the control socket: whether a thread takes a wake now, and one native queue
// add of its notice.
import { isRecord } from "../../core/validate.ts";
import type { DeliveryDiagnostic } from "../types.ts";
import type { QueueEntry } from "./inventory.ts";
import { type RpcClient, RpcError } from "./rpc.ts";

interface NativeMessage {
  readonly requestId: string;
  readonly recipient: string;
  readonly text: string;
}

function exact(value: unknown, message: NativeMessage): value is QueueEntry {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    value.id === "" ||
    value.clientUserMessageId !== message.requestId ||
    !Array.isArray(value.input) ||
    value.input.length !== 1
  ) {
    return false;
  }
  const item: unknown = value.input[0];
  // Installed 0.169 UserInput schema defaults omitted text_elements to []. No other normalization.
  return (
    isRecord(item) &&
    item.type === "text" &&
    item.text === message.text &&
    Object.keys(item).every((key) => ["type", "text", "text_elements"].includes(key)) &&
    (item.text_elements === undefined ||
      (Array.isArray(item.text_elements) && item.text_elements.length === 0))
  );
}

export async function readRecipient(client: RpcClient, recipient: string) {
  const read = await client.call("thread/read", { includeTurns: false, threadId: recipient });
  return isRecord(read) && isRecord(read.thread) ? read.thread : undefined;
}

export const ROOT_SOURCES = ["cli", "vscode", "exec", "appServer"] as const;

export function isRootRecipient(
  thread: unknown,
  recipient: string,
): thread is Record<string, unknown> {
  if (!isRecord(thread) || thread.id !== recipient || thread.parentThreadId != null) {
    return false;
  }
  const source = thread.source;
  return typeof source === "string" && ROOT_SOURCES.some((kind) => kind === source);
}

function refusedInput(category: "input-unavailable" | "state-unavailable"): DeliveryDiagnostic {
  return { category, classification: "refused", stage: "question-guard" };
}

/**
 * Null when the recipient accepts a wake now: it takes direct input and is idle unless its latest
 * turn still reads as in progress, or active with its latest turn in progress and waiting on no
 * question or approval. Otherwise the refusal diagnostic.
 */
export async function inputUnavailable(
  client: RpcClient,
  recipient: string,
): Promise<DeliveryDiagnostic | null> {
  const thread = await readRecipient(client, recipient);
  if (thread === undefined) {
    throw new Error("native thread shape unknown");
  }
  // A subagent's thread, or one of an unknown source, is not a session's and takes no wake.
  return isRootRecipient(thread, recipient)
    ? threadInputUnavailable(client, recipient, thread)
    : refusedInput("input-unavailable");
}

async function threadInputUnavailable(
  client: RpcClient,
  recipient: string,
  thread: Record<string, unknown>,
): Promise<DeliveryDiagnostic | null> {
  if (thread.canAcceptDirectInput !== true) {
    return refusedInput("input-unavailable");
  }
  const status = isRecord(thread.status) ? thread.status : {};
  const idle = status.type === "idle";
  const flags = status.activeFlags;
  if (!idle && (status.type !== "active" || !(Array.isArray(flags) && flags.length === 0))) {
    return refusedInput("state-unavailable");
  }
  const listed = await client.call("thread/turns/list", {
    itemsView: "notLoaded",
    limit: 1,
    sortDirection: "desc",
    threadId: recipient,
  });
  if (!isRecord(listed) || !Array.isArray(listed.data)) {
    throw new Error("native turn listing shape unknown");
  }
  const latest: unknown = listed.data[0];
  if (latest !== undefined && (!isRecord(latest) || typeof latest.id !== "string")) {
    throw new Error("native turn shape unknown");
  }
  const running = isRecord(latest) && latest.status === "inProgress";
  return running === !idle ? null : refusedInput("state-unavailable");
}

/**
 * Queue `message.text` once on its recipient with `thread/queue/add`. A native refusal is
 * `failed`; no response, or one that does not echo the request, is `ambiguous`: the notice may be
 * queued, and nothing sends it again.
 */
export async function queueAdd(
  client: RpcClient,
  message: NativeMessage,
): Promise<{
  readonly outcome: "accepted" | "ambiguous" | "failed";
  readonly detail: string | null;
}> {
  let response: unknown;
  try {
    response = await client.call("thread/queue/add", {
      clientUserMessageId: message.requestId,
      input: [{ text: message.text, text_elements: [], type: "text" }],
      threadId: message.recipient,
    });
  } catch (error) {
    return error instanceof RpcError
      ? { detail: error.diagnostic.category, outcome: "failed" }
      : { detail: "transport-unavailable", outcome: "ambiguous" };
  }
  const entry = isRecord(response) ? response.queuedSubmission : undefined;
  return exact(entry, message)
    ? { detail: null, outcome: "accepted" }
    : { detail: "binding-mismatch", outcome: "ambiguous" };
}
