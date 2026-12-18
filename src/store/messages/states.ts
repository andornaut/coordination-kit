// Which message states are open for the recipient and which the recipient has closed.
import type { MessageState } from "../types.ts";

/** States of a message its recipient has not closed. */
export const OPEN_MESSAGE_STATES: readonly MessageState[] = ["sent", "delivered"];

/** Whether `state` is `sent` or `delivered`. */
export function isOpenMessageState(state: unknown): boolean {
  return state === "sent" || state === "delivered";
}

/** Whether `state` is `handled` or `superseded`. */
export function isClosedMessageState(state: unknown): boolean {
  return state === "handled" || state === "superseded";
}
