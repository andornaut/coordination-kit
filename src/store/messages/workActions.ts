import { isRecord } from "../../core/encoding/pyjson.ts";
import type { Store } from "../db.ts";
import type { ProjectionRow } from "../projectionIndex.ts";
import type { Actor, WorkRef } from "../types.ts";
import { sendMessage } from "./messages.ts";
import { derivedId } from "./notices.ts";

export type WorkAction = "blocked" | "ready";

export function sendWorkAction(
  store: Store,
  actor: Actor,
  ref: WorkRef,
  action: WorkAction,
  recipient: string,
): string {
  const seq = store.head().seq;
  const work = `${ref.repository}:${ref.id}`;
  const id = derivedId("work-action", work, action, seq);
  sendMessage(store, actor, {
    body: action === "ready" ? `Review ready work ${work}.` : `Help clear the blocker on ${work}.`,
    id,
    intent: "unblock",
    links: [
      { kind: "work", ref: work },
      { kind: "work-action", ref: `${action}:${seq}` },
    ],
    to: recipient,
  });
  return id;
}

/** Only generated work notices are scoped to a current projection. Ordinary originals stay eligible. */
export function isCurrentWorkAction(store: Store, message: ProjectionRow): boolean {
  const rawLinks: unknown = JSON.parse(String(message.links ?? "[]"));
  if (!Array.isArray(rawLinks)) {
    return true;
  }
  const links = rawLinks.filter(isRecord);
  const work = links.find(({ kind }) => kind === "work")?.ref;
  const actionLink = links.find(({ kind }) => kind === "work-action")?.ref;
  if (typeof work !== "string" || typeof actionLink !== "string") {
    return true;
  }
  const match = /^(blocked|ready):([1-9]\d*)$/.exec(actionLink);
  if (match === null) {
    return true;
  }
  const [, action, sequence] = match;
  const seq = Number(sequence);
  if (
    action === undefined ||
    !Number.isSafeInteger(seq) ||
    message.id !== derivedId("work-action", work, action, seq)
  ) {
    return true;
  }
  const source = store.eventAt(seq);
  if (source?.kind !== `work.${action}` || source.actor.role !== message.from_role) {
    return true;
  }
  const { id, repository } = source.payload;
  if (typeof repository !== "string" || typeof id !== "string" || work !== `${repository}:${id}`) {
    return true;
  }
  const row = store.index.get("work", [repository, id]);
  if (row?.state !== action) {
    return false;
  }
  if (action === "blocked") {
    const block: unknown = JSON.parse(String(row.block ?? "null"));
    return isRecord(block) && block.owner === message.to_role;
  }
  const parent = store.index.get("work", [row.parent_repository ?? null, row.parent_id ?? null]);
  return (
    parent?.state !== "finished" && (parent?.owner == null || parent.owner === message.to_role)
  );
}
