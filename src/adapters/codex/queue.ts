import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

import { writeDurable, writeJsonDurable } from "../../core/files/durable.ts";
import { holdLockAsync } from "../../core/files/lock.ts";
import { isCanonicalUuid, sha256Hex } from "../../core/ids.ts";
import { isRecord } from "../../core/validate.ts";
import { type DeliveryDiagnostic, safeDeliveryDiagnostic } from "../types.ts";
import { queueEntries, type QueueEntry } from "./inventory.ts";
import { type RpcClient, RpcError } from "./rpc.ts";

/** The service resolves ownership and parent hops before selecting a transport. */
interface NativeMessage {
  readonly requestId: string;
  readonly recipient: string;
  readonly text: string;
}

export interface TransportReceipt {
  readonly diagnostic?: DeliveryDiagnostic;
  readonly requestId: string;
  readonly receiptSha256?: string;
  readonly status:
    | "accepted"
    | "queued"
    | "ambiguous"
    | "blocked"
    | "busy"
    | "deferred"
    | "rejected"
    | "unsupported"
    | "unavailable";
  readonly reason?: string;
  readonly queueId?: string;
}

export type CodexQueueProof = {
  readonly receiptSha256: string;
  readonly recipient: string;
  readonly textSha256: string;
} & (
  | { readonly status: "accepted"; readonly queueId: string }
  | { readonly status: "rejected" | "unsupported"; readonly queueId?: never }
);

type ReadTerminalProof = (requestId: string) => CodexQueueProof | undefined;

/** Queue add may wake a loaded idle thread. Unknown clearance never permits native mutation. */
export type QueueClearance = {
  readonly diagnostic?: DeliveryDiagnostic;
  readonly status: "clear" | "blocked" | "unavailable";
};
interface QueueGuards {
  /** Must check the store guard and `inputUnavailable` on this same connection. */
  readonly beforeAdd: (client: RpcClient, message: NativeMessage) => Promise<QueueClearance>;
}

function bound(value: unknown, message: NativeMessage): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    value.recipient === message.recipient &&
    value.clientUserMessageId === message.requestId &&
    value.text === message.text
  );
}

function valid(message: NativeMessage): boolean {
  return (
    isCanonicalUuid(message.recipient) &&
    /^[A-Za-z0-9_-]+$/.test(message.requestId) &&
    typeof message.text === "string"
  );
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

/**
 * Whether the thread is archived. `thread/read` does not say, so this lists archived root threads
 * restricted to the one ID, an indexed lookup.
 */
export async function threadArchived(client: RpcClient, recipient: string): Promise<boolean> {
  const listed = await client.call("thread/list", {
    archived: true,
    includedThreadIds: [recipient],
    limit: 1,
    sourceKinds: ROOT_SOURCES,
  });
  if (!isRecord(listed) || !Array.isArray(listed.data)) {
    throw new Error("native thread listing shape unknown");
  }
  return listed.data.some((thread) => isRecord(thread) && thread.id === recipient);
}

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
 * Null when the recipient accepts a wake now: it takes direct input, waits on no question or
 * approval, and its latest turn is completed while idle or in progress while active, or it is idle
 * with no turn yet. Otherwise the refusal diagnostic.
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
  const flags = status.activeFlags;
  if (status.type === "active" && !(Array.isArray(flags) && flags.length === 0)) {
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
  // A new thread has no turn yet: idle, it accepts a wake.
  const ready = isRecord(latest)
    ? (status.type === "active" && latest.status === "inProgress") ||
      (status.type === "idle" && latest.status === "completed")
    : status.type === "idle";
  return ready ? null : refusedInput("state-unavailable");
}

function result(
  message: NativeMessage,
  status: TransportReceipt["status"],
  reason?: string,
  queueId?: string,
  diagnostic?: unknown,
  receiptSha256?: string,
): TransportReceipt {
  const safe = safeDeliveryDiagnostic(diagnostic);
  return {
    ...(safe === undefined ? {} : { diagnostic: safe }),
    requestId: message.requestId,
    status,
    ...(reason === undefined ? {} : { reason }),
    ...(queueId === undefined ? {} : { queueId }),
    ...(receiptSha256 === undefined ? {} : { receiptSha256 }),
  };
}

function receiptBytes(path: string): Buffer | undefined {
  try {
    return readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    return undefined;
  }
}

function writeTerminalReceipt(path: string, receipt: Record<string, unknown>): string {
  const bytes = Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  writeDurable(path, bytes);
  if (!receiptBytes(path)?.equals(bytes)) {
    throw new Error("terminal receipt changed");
  }
  return sha256Hex(bytes);
}

function rejected(error: unknown): TransportReceipt["status"] {
  return error instanceof RpcError
    ? error.code === -32601
      ? "unsupported"
      : "rejected"
    : "ambiguous";
}

async function reconcile(
  client: RpcClient,
  path: string,
  message: NativeMessage,
  state: Record<string, unknown>,
): Promise<TransportReceipt> {
  let entries: QueueEntry[];
  try {
    entries = await queueEntries(client, message.recipient);
  } catch {
    return result(message, "ambiguous", "queue reconciliation unavailable; do not resend");
  }
  const matches = entries.filter((entry) => entry.clientUserMessageId === message.requestId);
  const entry = matches[0];
  if (matches.length === 1 && exact(entry, message)) {
    const receiptSha256 = writeTerminalReceipt(path, {
      ...state,
      queueId: entry.id,
      status: "accepted",
    });
    return result(message, "accepted", undefined, entry.id, undefined, receiptSha256);
  }
  writeJsonDurable(path, { ...state, status: "ambiguous" });
  return result(
    message,
    "ambiguous",
    matches.length
      ? "queue binding or payload mismatch; do not resend"
      : "queue absence does not prove non-acceptance; do not resend",
  );
}

async function operate(
  admission: { started: boolean },
  client: RpcClient | null,
  path: string,
  message: NativeMessage,
  guards?: QueueGuards,
  readTerminalProof?: ReadTerminalProof,
): Promise<TransportReceipt> {
  if (!valid(message)) {
    return result(message, "blocked", "invalid message binding");
  }
  mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  const lock = await holdLockAsync(`${path}.lock`);
  try {
    const bytes = receiptBytes(path);
    const previous: unknown = bytes === undefined ? undefined : JSON.parse(bytes.toString("utf8"));
    if (bytes === undefined) {
      const proof = readTerminalProof?.(message.requestId);
      if (proof !== undefined) {
        if (proof.recipient !== message.recipient || proof.textSha256 !== sha256Hex(message.text)) {
          return result(message, "ambiguous", "durable receipt binding mismatch; do not resend");
        }
        return result(
          message,
          proof.status,
          undefined,
          proof.queueId,
          undefined,
          proof.receiptSha256,
        );
      }
    }
    if (previous !== undefined && !bound(previous, message)) {
      return result(message, "blocked", "receipt binding or payload mismatch");
    }
    if (
      isRecord(previous) &&
      previous.status === "accepted" &&
      typeof previous.queueId === "string" &&
      previous.queueId !== ""
    ) {
      return result(
        message,
        "accepted",
        undefined,
        previous.queueId,
        undefined,
        bytes === undefined ? undefined : sha256Hex(bytes),
      );
    }
    const uncertain =
      isRecord(previous) && (previous.status === "sending" || previous.status === "ambiguous");
    admission.started = uncertain;
    if (uncertain && previous.status === "sending") {
      previous.status = "ambiguous";
      writeJsonDurable(path, previous);
    }
    const refuse = (
      status: "blocked" | "unavailable",
      reason: string,
      diagnostic?: DeliveryDiagnostic,
    ): TransportReceipt =>
      result(
        message,
        uncertain ? "ambiguous" : status,
        uncertain ? "previous send outcome unknown; reconciliation refused; do not resend" : reason,
        undefined,
        uncertain
          ? {
              ...(safeDeliveryDiagnostic(previous.diagnostic) ?? {
                category: "unknown",
                stage: "receipt",
              }),
              classification: "outcome-unknown",
            }
          : (diagnostic ?? {
              category: "decision-clearance",
              classification: "refused",
              stage: "local",
            }),
      );
    if (isRecord(previous) && !uncertain) {
      const status = previous.status;
      return status === "unsupported" || status === "rejected"
        ? result(
            message,
            status,
            "previous native refusal; do not resend",
            undefined,
            previous.diagnostic,
            bytes === undefined ? undefined : sha256Hex(bytes),
          )
        : result(message, "ambiguous", "receipt status unavailable; do not resend");
    }
    if (guards === undefined || client === null) {
      return refuse("blocked", "explicit queue clearance required; keep queued locally");
    }
    try {
      const clearance = await guards.beforeAdd(client, message);
      if (clearance.status !== "clear") {
        return refuse(
          clearance.status,
          "queue clearance unavailable; keep queued locally",
          clearance.diagnostic,
        );
      }
    } catch (error) {
      return refuse(
        "blocked",
        "queue clearance unavailable; keep queued locally",
        error instanceof RpcError
          ? { ...error.diagnostic, stage: "question-guard" }
          : { category: "unknown", classification: "refused", stage: "question-guard" },
      );
    }
    try {
      if (!isRootRecipient(await readRecipient(client, message.recipient), message.recipient)) {
        return refuse("blocked", "worker parent required or recipient thread unavailable", {
          category: "binding-mismatch",
          classification: "refused",
          method: "thread/read",
          stage: "question-guard",
        });
      }
    } catch (error) {
      return refuse(
        "unavailable",
        "recipient thread unavailable",
        error instanceof RpcError
          ? { ...error.diagnostic, stage: "question-guard" }
          : {
              category: "history-unavailable",
              classification: "unavailable",
              method: "thread/read",
              stage: "question-guard",
            },
      );
    }
    if (isRecord(previous)) {
      return await reconcile(client, path, message, previous);
    }
    try {
      const clearance = await guards.beforeAdd(client, message);
      if (clearance.status !== "clear") {
        return refuse(
          clearance.status,
          "queue clearance unavailable; keep queued locally",
          clearance.diagnostic,
        );
      }
    } catch (error) {
      return refuse(
        "blocked",
        "queue clearance unavailable; keep queued locally",
        error instanceof RpcError
          ? { ...error.diagnostic, stage: "question-guard" }
          : { category: "unknown", classification: "refused", stage: "question-guard" },
      );
    }
    const state = {
      clientUserMessageId: message.requestId,
      recipient: message.recipient,
      status: "sending",
      text: message.text,
    };
    writeJsonDurable(path, state);
    admission.started = true;
    let response: unknown;
    try {
      response = await client.call("thread/queue/add", {
        clientUserMessageId: message.requestId,
        input: [{ text: message.text, text_elements: [], type: "text" }],
        threadId: message.recipient,
      });
    } catch (error) {
      const status = rejected(error);
      const diagnostic: DeliveryDiagnostic =
        error instanceof RpcError
          ? { ...error.diagnostic, method: "thread/queue/add", stage: "native-send" }
          : {
              category: "transport-unavailable",
              classification: "outcome-unknown",
              method: "thread/queue/add",
              stage: "native-send",
            };
      const terminal = { ...state, diagnostic, status };
      let receiptSha256: string | undefined;
      if (status === "ambiguous") {
        writeJsonDurable(path, terminal);
      } else {
        receiptSha256 = writeTerminalReceipt(path, terminal);
      }
      return result(
        message,
        status,
        status === "ambiguous"
          ? "response unavailable; do not resend"
          : "native queue request refused",
        undefined,
        diagnostic,
        receiptSha256,
      );
    }
    const entry = isRecord(response) ? response.queuedSubmission : undefined;
    if (!exact(entry, message)) {
      writeJsonDurable(path, { ...state, status: "ambiguous" });
      return result(
        message,
        "ambiguous",
        "queue response binding or payload mismatch; do not resend",
      );
    }
    const receiptSha256 = writeTerminalReceipt(path, {
      ...state,
      queueId: entry.id,
      status: "accepted",
    });
    return result(message, "accepted", undefined, entry.id, undefined, receiptSha256);
  } finally {
    lock.release();
  }
}

function queueMessage(
  client: RpcClient | null,
  path: string,
  message: NativeMessage,
  guards?: QueueGuards,
  readTerminalProof?: ReadTerminalProof,
): Promise<TransportReceipt> {
  const admission = { started: true };
  return operate(admission, client, path, message, guards, readTerminalProof).catch(() =>
    result(
      message,
      admission.started ? "ambiguous" : "unavailable",
      admission.started
        ? "receipt or transport unavailable; do not resend"
        : "receipt preparation unavailable",
    ),
  );
}

/** The caller supplies existing connectControl routing, never a new frontend. */
export function codexQueueTransport(ports: {
  readonly connect: () => Promise<RpcClient>;
  readonly guards?: QueueGuards;
  /** Reads the durable terminal outcome under the receipt lock if the loose copy is absent. */
  readonly readTerminalProof?: ReadTerminalProof;
  /** Local registry and store guard check before connecting. No native probes here. */
  readonly canConnect?: (message: NativeMessage) => boolean;
}): {
  send(receiptPath: string, message: NativeMessage): Promise<TransportReceipt>;
} {
  return {
    async send(path, message) {
      let locallyClear = false;
      try {
        locallyClear = ports.guards !== undefined && ports.canConnect?.(message) === true;
      } catch {
        // Unknown owner or HOLD state leaves the message local.
      }
      if (!locallyClear) {
        return queueMessage(null, path, message, undefined, ports.readTerminalProof);
      }
      let client: RpcClient;
      try {
        client = await ports.connect();
      } catch (error) {
        const previous = await queueMessage(
          null,
          path,
          message,
          undefined,
          ports.readTerminalProof,
        );
        return previous.status === "blocked"
          ? {
              diagnostic:
                error instanceof RpcError
                  ? { ...error.diagnostic, stage: "connection" as const }
                  : {
                      category: "transport-unavailable" as const,
                      classification: "unavailable" as const,
                      stage: "connection" as const,
                    },
              reason: "transport unavailable",
              requestId: message.requestId,
              status: "unavailable",
            }
          : previous;
      }
      try {
        return await queueMessage(client, path, message, ports.guards, ports.readTerminalProof);
      } finally {
        client.close();
      }
    },
  };
}
