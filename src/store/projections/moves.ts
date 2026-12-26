// A move ends the open items of a project in one store and opens them in that of the other
// workspace.
import { type ProjectionIndex, updateRow } from "../projectionIndex.ts";
import type { Projection, StoredEvent } from "../types.ts";

/**
 * The event both stores record: `to` in the one the projects leave, `from` in the one they join,
 * with the IDs of the messages, questions and work items that moved.
 */
export const MOVE_KIND = "project.moved";

export type MovedList = "messages" | "questions" | "work";

/** The IDs under `list` of a move event. */
export function movedIds(event: Pick<StoredEvent, "payload">, list: MovedList): readonly string[] {
  return (event.payload[list] as readonly string[] | undefined) ?? [];
}

/**
 * Items that leave close, except work records, which go. Items that arrive drop the rows of an
 * earlier departure, since the events after this one open them again.
 */
function moved(index: ProjectionIndex, event: StoredEvent): void {
  const { to } = event.payload;
  const leaves = typeof to === "string";
  for (const id of movedIds(event, "messages")) {
    if (leaves) {
      updateRow(index, "messages", [id], { closed_at: event.at, state: "closed" });
    } else {
      index.remove("messages", [id]);
    }
  }
  for (const id of movedIds(event, "questions")) {
    if (leaves) {
      const reason = `moved to ${to}`;
      updateRow(index, "questions", [id], { closed_at: event.at, reason, state: "cancelled" });
    } else {
      index.remove("questions", [id]);
    }
  }
  for (const item of movedIds(event, "work")) {
    index.remove("work", item.split(":"));
  }
}

export const MOVES_PROJECTION: Projection = { apply: { [MOVE_KIND]: moved } };
