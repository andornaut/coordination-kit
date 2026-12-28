import { isRecord } from "../../core/validate.ts";
import type { Store } from "../db.ts";
import type { ProjectionRow } from "../projectionIndex.ts";
import { type Actor, ensure, type WorkRef } from "../types.ts";
import type { WorkRecord } from "../work-records/work.ts";
import { closeWorkStarts, messageRow, sendMessage } from "./messages.ts";
import { derivedId } from "./notices.ts";

type WorkAction = "blocked" | "taken";

const BODIES: Readonly<Record<WorkAction, (work: string) => string>> = {
  blocked: (work) => `Help clear the blocker on ${work}.`,
  taken: (work) => `You now have work ${work}.`,
};

/** The last part of a transition's key, which names the transition in its notice. */
const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Send the notice of the `action` transition the caller just recorded for `ref`, in the same
 * transaction. The notice names the transition by the last part of its event key, which
 * `store prune` keeps, never by a sequence number. With `session` it is for that session alone.
 */
export function sendWorkAction(
  store: Store,
  actor: Actor,
  ref: WorkRef,
  action: WorkAction,
  recipient: string,
  session?: string,
): string {
  const work = `${ref.repository}:${ref.id}`;
  const source = store.eventAt(store.head().seq);
  const prefix = `work.${action}:${work}:`;
  const token = source?.key.startsWith(prefix) === true ? source.key.slice(prefix.length) : "";
  ensure(source?.kind === `work.${action}` && TOKEN.test(token), "work-action-source-missing");
  const id = derivedId("work-action", work, action, token);
  const sent = sendMessage(store, actor, {
    body: BODIES[action](work),
    id,
    links: [
      { kind: "work", ref: work },
      { kind: "work-action", ref: `${action}:${token}` },
    ],
    to: recipient,
    ...(session === undefined ? {} : { session }),
  });
  ensure(!sent.duplicate, "event-key-conflict");
  return id;
}

/**
 * Send `session`, the one-off session that has the item of `record`, the message with `body`, which gets
 * the ID of the message. One message goes out for each take and conversation, so a repeated start sends
 * none that an earlier one sent. After a `/clear` the new message closes the earlier one.
 */
export function sendWorkStart(
  store: Store,
  actor: Actor,
  { assignee, id: item, repository }: WorkRecord,
  session: { readonly address: string; readonly conversation: string; readonly name: string },
  body: (id: string) => string,
): string {
  const work = `${repository}:${item}`;
  const id = derivedId("work-start", work, assignee!.takenAt, session.conversation);
  if (messageRow(store, id) === undefined) {
    closeWorkStarts(store, actor, work);
    sendMessage(store, actor, {
      body: body(id),
      id,
      item: work,
      links: [{ kind: "work", ref: work }],
      session: session.name,
      to: session.address,
    });
  }
  return id;
}

/** Tell the owner of a parent that its child item `ref` closed as `status`, once per item. */
export function sendWorkClosed(
  store: Store,
  actor: Actor,
  ref: WorkRef,
  status: string,
  recipient: string,
): string {
  const work = `${ref.repository}:${ref.id}`;
  const id = derivedId("work-closed", work);
  sendMessage(store, actor, {
    body: `Work ${work}, a part of your item, is closed as ${status}.`,
    id,
    links: [{ kind: "work", ref: work }],
    to: recipient,
  });
  return id;
}

/**
 * Only generated work notices are scoped to a current projection. Ordinary messages stay eligible.
 */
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
  const at = actionLink.indexOf(":");
  const action = actionLink.slice(0, at);
  const token = actionLink.slice(at + 1);
  if (
    (action !== "blocked" && action !== "taken") ||
    !TOKEN.test(token) ||
    message.id !== derivedId("work-action", work, action, token)
  ) {
    return true;
  }
  const source = store.event(`work.${action}:${work}:${token}`);
  if (source?.kind !== `work.${action}` || source.actor.address !== message.from_address) {
    return true;
  }
  const { id, repository } = source.payload;
  if (typeof repository !== "string" || typeof id !== "string" || work !== `${repository}:${id}`) {
    return true;
  }
  const row = store.index.get("work", [repository, id]);
  if (action === "taken") {
    return row?.assignee === message.session;
  }
  const block: unknown = JSON.parse(String(row?.block ?? "null"));
  return isRecord(block) && block.owner === message.to_address;
}
