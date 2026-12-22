// Which message states are open and which closed.
import type { MessageState } from "../types.ts";

/** States of a message nobody has closed. */
export const OPEN_MESSAGE_STATES: readonly MessageState[] = ["sent", "taken"];

/** Whether `state` is `sent` or `taken`. */
export function isOpenMessageState(state: unknown): boolean {
  return state === "sent" || state === "taken";
}
