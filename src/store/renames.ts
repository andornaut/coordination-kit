// History under a renamed app or crew reads under its current name. The journal keeps the names it
// recorded, and `app rename` and `crew rename` record each rename as a `name.renamed` event, with
// the sessions whose names it changed. Each read maps the structured fields that name an app, a
// crew, a session or a work item through the renames recorded after the event. Free text, bodies
// and evidence stay as recorded.
import type { Json, JsonObject, StoredEvent } from "./types.ts";

/** The journal event kind of one rename. */
export const RENAME_KIND = "name.renamed";

/** A session name and the name a rename gives it. */
export interface SessionMove {
  readonly from: string;
  readonly to: string;
}

/** One rename: an app ID with its crew keys, or one crew key, and the sessions it renamed. */
export interface RenameStep {
  readonly kind: "app" | "role";
  readonly from: string;
  readonly to: string;
  readonly sessions?: readonly SessionMove[];
}

/** KEY under the rename: a role maps only itself; an app maps itself and its `APP/ROLE` keys. */
export function renamedKey(step: RenameStep, key: string): string {
  const { from, kind, to } = step;
  if (kind === "role") {
    return key === from ? to : key;
  }
  return key === from || key.startsWith(`${from}/`) ? `${to}${key.slice(from.length)}` : key;
}

/** The step a `name.renamed` event records, or undefined for any other event. */
export function renameStep(event: Pick<StoredEvent, "kind" | "payload">): RenameStep | undefined {
  if (event.kind !== RENAME_KIND) {
    return undefined;
  }
  const { from, kind, sessions, to } = event.payload;
  if (!(
    (kind === "app" || kind === "role") &&
    typeof from === "string" &&
    typeof to === "string"
  )) {
    return undefined;
  }
  const moves = Array.isArray(sessions)
    ? sessions.flatMap((move) => {
        const { from: name, to: renamed } = (move ?? {}) as JsonObject;
        return typeof name === "string" && typeof renamed === "string"
          ? [{ from: name, to: renamed }]
          : [];
      })
    : [];
  return { from, kind, to, ...(moves.length === 0 ? {} : { sessions: moves }) };
}

/** The journal key of a rename: one per former and current name. */
export function renameEventKey(step: RenameStep): string {
  return `${RENAME_KIND}:${step.kind}:${step.from}:${step.to}`;
}

/** The renames a store reads its events under: each recorded step, for the events before it. */
export class NameHistory {
  readonly #steps: { readonly seq: number; readonly step: RenameStep }[] = [];
  readonly #cache = new Map<number, Renames | undefined>();

  get size(): number {
    return this.#steps.length;
  }

  /** The recorded steps in journal order. */
  steps(): readonly RenameStep[] {
    return this.#steps.map(({ step }) => step);
  }

  has(seq: number): boolean {
    return this.#steps.some((entry) => entry.seq === seq);
  }

  add(seq: number, step: RenameStep): void {
    this.#steps.push({ seq, step });
    this.#steps.sort((a, b) => a.seq - b.seq);
    this.#cache.clear();
  }

  /** Forget the steps after the first `size`, as a failed transaction does. */
  truncate(size: number): void {
    if (this.#steps.length > size) {
      this.#steps.length = size;
      this.#cache.clear();
    }
  }

  /** The renames an event recorded at `seq` reads under; 0 maps every recorded name. */
  at(seq: number): Renames | undefined {
    const first = this.#steps.findIndex((entry) => entry.seq > seq);
    const from = first < 0 ? this.#steps.length : first;
    if (this.#cache.has(from)) {
      return this.#cache.get(from);
    }
    const later = this.#steps.slice(from).map(({ step }) => step);
    const renames =
      later.length === 0
        ? undefined
        : {
            app: (name: string) =>
              later.reduce(
                (current, step) =>
                  step.kind === "app" && current === step.from ? step.to : current,
                name,
              ),
            role: (name: string) =>
              later.reduce((current, step) => renamedKey(step, current), name),
            session: (name: string) =>
              later.reduce(
                (current, step) =>
                  step.sessions?.find((move) => move.from === current)?.to ?? current,
                name,
              ),
          };
    this.#cache.set(from, renames);
    return renames;
  }
}

/** The current name of a recorded app ID, crew key or session name. */
export interface Renames {
  readonly app: (name: string) => string;
  readonly role: (name: string) => string;
  readonly session: (name: string) => string;
}

/** Fields whose string value is a role key. */
const ROLE_FIELDS = new Set([
  "actor",
  "blockOwner",
  "by",
  "issuer",
  "owner",
  "ownerRole",
  "parentRole",
  "recipient",
  "requiredOwner",
  "role",
  "sender",
]);

/** Fields whose string value is an app ID. */
const APP_FIELDS = new Set(["app", "game", "pairedRepository", "repository"]);

/** Fields whose string value is a work reference, `APP:WORK_ID`. */
const WORK_FIELDS = new Set(["dependsOn", "item", "parent", "work"]);

/** Fields whose string value is a session name, and arrays of session names. */
const SESSION_FIELDS = new Set(["broadcast", "lead", "session"]);

/** Arrays of role keys, or of objects with a `role`. */
const ROLE_LISTS = new Set(["claudeRoles", "roles"]);

/** `APP:WORK_ID[,APP:WORK_ID...]` with each app mapped; a bare ID is unchanged. */
function workRefs(renames: Renames, value: string): string {
  return value
    .split(",")
    .map((ref) => {
      const at = ref.indexOf(":");
      return at <= 0 ? ref : `${renames.app(ref.slice(0, at))}${ref.slice(at)}`;
    })
    .join(",");
}

/** A hold scope: `crew:ADDRESS`, `app:APP` or `work:` references. */
function scope(renames: Renames, value: string): string {
  const at = value.indexOf(":");
  const kind = value.slice(0, at);
  const rest = value.slice(at + 1);
  if (at < 0) {
    return value;
  }
  if (kind === "crew") {
    return `crew:${renames.role(rest)}`;
  }
  if (kind === "app") {
    return `app:${renames.app(rest)}`;
  }
  return kind === "work" ? `work:${workRefs(renames, rest)}` : value;
}

function text(renames: Renames, field: string, value: string, messageEndpoint: boolean): string {
  if (ROLE_FIELDS.has(field) || (messageEndpoint && (field === "from" || field === "to"))) {
    return field === "by" && value === "user" ? value : renames.role(value);
  }
  if (APP_FIELDS.has(field)) {
    return renames.app(value);
  }
  if (WORK_FIELDS.has(field)) {
    return workRefs(renames, value);
  }
  if (SESSION_FIELDS.has(field)) {
    return renames.session(value);
  }
  return field === "scope" ? scope(renames, value) : value;
}

function mapJson(renames: Renames, value: Json, field: string, endpoints: boolean): Json {
  if (typeof value === "string") {
    return text(renames, field, value, endpoints);
  }
  if (Array.isArray(value)) {
    const item = ROLE_LISTS.has(field) ? "role" : field;
    return mapList(renames, value, item, endpoints);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  return mapObject(renames, value as JsonObject, field === "unread");
}

function mapList(renames: Renames, value: readonly Json[], field: string, endpoints: boolean) {
  let changed = false;
  const next = value.map((item) => {
    const mapped = mapJson(renames, item, field, endpoints);
    changed ||= mapped !== item;
    return mapped;
  });
  return changed ? next : value;
}

/** A link or transfer to a work item names it in `ref`. */
function mapObject(renames: Renames, value: JsonObject, endpoints: boolean): JsonObject {
  let changed = false;
  const next: Record<string, Json> = {};
  for (const [field, child] of Object.entries(value)) {
    const mapped =
      field === "ref" && value.kind === "work" && typeof child === "string"
        ? workRefs(renames, child)
        : mapJson(renames, child, field, endpoints);
    changed ||= mapped !== child;
    next[field] = mapped;
  }
  return changed ? next : value;
}

/** A recorded payload with its names mapped, or the same object when nothing changes. */
export function renamePayload(renames: Renames, kind: string, payload: JsonObject): JsonObject {
  return mapObject(renames, payload, kind.startsWith("msg."));
}

/** Event keys that embed a name: `work.*:APP:WORK_ID`. */
export function renameKey(renames: Renames, event: Pick<StoredEvent, "key" | "kind">): string {
  const { key, kind } = event;
  if (kind.startsWith("work.") && key.startsWith(`${kind}:`)) {
    const rest = key.slice(kind.length + 1);
    const at = rest.indexOf(":");
    return at <= 0 ? key : `${kind}:${renames.app(rest.slice(0, at))}${rest.slice(at)}`;
  }
  return key;
}

/** The event as it reads under current names, or the same object when nothing changes. */
export function renameEvent(renames: Renames, event: StoredEvent): StoredEvent {
  const role = event.actor.role === null ? null : renames.role(event.actor.role);
  const payload = renamePayload(renames, event.kind, event.payload);
  const key = renameKey(renames, event);
  if (role === event.actor.role && payload === event.payload && key === event.key) {
    return event;
  }
  return {
    ...event,
    actor: role === event.actor.role ? event.actor : { ...event.actor, role },
    key,
    payload,
  };
}
