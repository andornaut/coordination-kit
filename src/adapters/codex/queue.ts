// Codex wakes through the control socket: whether a thread takes a wake now, and its notice, which
// steers a running turn or else goes to the native queue.
import { isRecord } from "../../core/validate.ts";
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
  // Accept text_elements only when omitted or empty; otherwise match the request exactly.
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

const ROOT_SOURCES = ["cli", "vscode", "exec", "appServer"] as const;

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

/** Whether THREAD runs no turn. One whose last turn failed, for example on a usage limit, is in `systemError`. */
export const isIdle = ({ status }: Record<string, unknown>): boolean =>
  isRecord(status) && (status.type === "idle" || status.type === "systemError");

type InputRefusal = "input-unavailable" | "state-unavailable";

/**
 * The turn a recipient runs, null when it is idle, or the reason it takes no wake now. An idle one whose
 * latest turn was interrupted is HELD: Codex starts nothing from its queue until someone types.
 */
type RecipientInput =
  { readonly held: boolean; readonly turn: string | null } | { readonly refusal: InputRefusal };

/**
 * A recipient accepts a wake when it takes direct input and is idle unless its latest turn still
 * reads as in progress, or active with its latest turn in progress and waiting on no question or
 * approval.
 */
export async function recipientInput(
  client: RpcClient,
  recipient: string,
): Promise<RecipientInput> {
  const thread = await readRecipient(client, recipient);
  if (thread === undefined) {
    throw new Error("native thread shape unknown");
  }
  // A subagent's thread, or one of an unknown source, is not a session's and takes no wake.
  return isRootRecipient(thread, recipient)
    ? threadInput(client, recipient, thread)
    : { refusal: "input-unavailable" };
}

async function threadInput(
  client: RpcClient,
  recipient: string,
  thread: Record<string, unknown>,
): Promise<RecipientInput> {
  if (thread.canAcceptDirectInput !== true) {
    return { refusal: "input-unavailable" };
  }
  const status = isRecord(thread.status) ? thread.status : {};
  const idle = isIdle(thread);
  const flags = status.activeFlags;
  if (!idle && (status.type !== "active" || !(Array.isArray(flags) && flags.length === 0))) {
    return { refusal: "state-unavailable" };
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
  const turn = latest?.status === "inProgress" ? (latest.id as string) : null;
  return (turn === null) === idle
    ? { held: latest?.status === "interrupted", turn }
    : { refusal: "state-unavailable" };
}

/**
 * Start the queue of a held recipient, and return whether Codex did. Otherwise the notice stays queued
 * for the next input, and nothing may send it again.
 */
export async function startQueue(client: RpcClient, recipient: string): Promise<boolean> {
  try {
    await client.call("thread/queue/start", { threadId: recipient });
    return true;
  } catch {
    return false;
  }
}

interface Sent {
  readonly outcome: "accepted" | "ambiguous" | "failed";
  readonly detail: string | null;
}

/**
 * Send `message.text` once to its recipient: into the running `turn` with `turn/steer`, else to
 * its queue with `thread/queue/add`. A refused steer, as when the turn just ended or is a review or
 * a compaction, placed nothing, so the notice is queued. A refused queue add is `failed`. No
 * response, or one that does not match the request, is `ambiguous`: the notice may have arrived,
 * and nothing sends it again.
 */
export async function sendNotice(
  client: RpcClient,
  turn: string | null,
  message: NativeMessage,
): Promise<Sent> {
  const params = {
    clientUserMessageId: message.requestId,
    input: [{ text: message.text, text_elements: [], type: "text" }],
    threadId: message.recipient,
  };
  if (turn !== null) {
    try {
      const steered = await client.call("turn/steer", { ...params, expectedTurnId: turn });
      return isRecord(steered) && steered.turnId === turn
        ? { detail: null, outcome: "accepted" }
        : { detail: "binding-mismatch", outcome: "ambiguous" };
    } catch (error) {
      if (!(error instanceof RpcError)) {
        return { detail: "transport-unavailable", outcome: "ambiguous" };
      }
    }
  }
  let response: unknown;
  try {
    response = await client.call("thread/queue/add", params);
  } catch (error) {
    return error instanceof RpcError
      ? { detail: error.category, outcome: "failed" }
      : { detail: "transport-unavailable", outcome: "ambiguous" };
  }
  const entry = isRecord(response) ? response.queuedSubmission : undefined;
  return exact(entry, message)
    ? { detail: null, outcome: "accepted" }
    : { detail: "binding-mismatch", outcome: "ambiguous" };
}
