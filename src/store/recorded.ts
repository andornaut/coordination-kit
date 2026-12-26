// The recorded form of events. The journal keeps the names of its first releases: an address is
// `crew` there, a list of roles is `crews`, a project is an `app`, a rename has the kind `app` or
// `crew`, and a wake has the command `inbox` and the reason `manual-inbox-required`. Event keys and
// hashes are made of that form. Everything outside the journal reads and writes `StoredEvent`.
import type { Actor, EventInput, Json, JsonObject, StoredEvent } from "./types.ts";

/** The journal event kind of one rename. */
export const RENAME_KIND = "name.renamed";

interface RecordedActor extends Omit<Actor, "address"> {
  readonly crew: string | null;
}

/** An event as the journal holds it. */
export interface RecordedEvent extends Omit<StoredEvent, "actor"> {
  readonly actor: RecordedActor;
}

/** Each field by its recorded name. */
const RECORDED_FIELDS = new Map([
  ["address", "crew"],
  ["fromAddress", "fromCrew"],
  ["listCommand", "inbox"],
  ["project", "app"],
  ["projects", "apps"],
  ["roles", "crews"],
]);
const FIELDS = new Map([...RECORDED_FIELDS].map(([field, recorded]) => [recorded, field]));

/** VALUE with the fields that `names` holds renamed at every depth. */
function renameFields(value: Json, names: ReadonlyMap<string, string>): Json {
  if (Array.isArray(value)) {
    return value.map((item: Json) => renameFields(item, names));
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([field, child]) => [
      names.get(field) ?? field,
      renameFields(child as Json, names),
    ]),
  );
}

/** The reason of a wake to a session that reads its messages by hand, and its recorded name. */
export const MANUAL_LIST_REQUIRED = "manual-list-required";
const RECORDED_MANUAL = "manual-inbox-required";

/** The field that holds the reason of a wake, by the kind of its event. */
const REASON_FIELDS = new Map([
  ["wake.completed", "detail"],
  ["wake.refused", "reason"],
]);

/** The payload of an event of KIND with the wake reason `from` named `to`. */
function renameReason(kind: string, payload: JsonObject, from: string, to: string): JsonObject {
  const field = REASON_FIELDS.get(kind);
  return field !== undefined && payload[field] === from ? { ...payload, [field]: to } : payload;
}

/** The kind of a rename as its event and its key record it. */
export function recordedRename(kind: "project" | "role"): "app" | "crew" {
  return kind === "role" ? "crew" : "app";
}

/** The actor and payload of a new event as the journal records them. */
export function recordedForm({
  actor: { address, ...actor },
  kind,
  payload,
}: Pick<EventInput, "actor" | "kind" | "payload">): Pick<RecordedEvent, "actor" | "payload"> {
  const recorded = renameReason(
    kind,
    renameFields(payload, RECORDED_FIELDS) as JsonObject,
    MANUAL_LIST_REQUIRED,
    RECORDED_MANUAL,
  );
  return {
    actor: { ...actor, crew: address },
    payload:
      kind === RENAME_KIND
        ? { ...recorded, kind: recordedRename(payload.kind as "project" | "role") }
        : recorded,
  };
}

/** The recorded form of an event that reads under its current names. */
export function recordedEvent(event: StoredEvent): RecordedEvent {
  return { ...event, ...recordedForm(event) };
}

/** The recorded event under the names that the rest of the code reads. */
export function readForm(event: RecordedEvent): StoredEvent {
  const { crew, ...actor } = event.actor;
  const payload = renameReason(
    event.kind,
    renameFields(event.payload, FIELDS) as JsonObject,
    RECORDED_MANUAL,
    MANUAL_LIST_REQUIRED,
  );
  return {
    ...event,
    actor: { ...actor, address: crew },
    payload:
      event.kind === RENAME_KIND
        ? { ...payload, kind: payload.kind === "crew" ? "role" : "project" }
        : payload,
  };
}
