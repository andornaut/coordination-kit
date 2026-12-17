// History under a renamed app or role reads under its current name. The journal keeps the names it
// recorded; each read maps the structured fields that name an app, a role or a work item through
// the configuration's `renamed` map. Free text, bodies and evidence stay as recorded.
import { currentName, type WorkspaceConfig } from "../core/configuration/config.ts";
import type { Json, JsonObject, StoredEvent } from "./types.ts";

/** The current name of a recorded app ID or role key. */
export interface Renames {
  readonly app: (name: string) => string;
  readonly role: (name: string) => string;
}

/** The renames a configuration records, or undefined when it records none. */
export function configRenames(config: Pick<WorkspaceConfig, "renamed">): Renames | undefined {
  if (config.renamed === undefined || Object.keys(config.renamed).length === 0) {
    return undefined;
  }
  return {
    app: (name) => currentName(config, name, "app"),
    role: (name) => currentName(config, name),
  };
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
const WORK_FIELDS = new Set(["dependsOn", "parent", "work"]);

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

/** A hold scope: `role:ROLE`, `app:APP` or `work:` references. */
function scope(renames: Renames, value: string): string {
  const at = value.indexOf(":");
  const kind = value.slice(0, at);
  const rest = value.slice(at + 1);
  if (at < 0) {
    return value;
  }
  if (kind === "role") {
    return `role:${renames.role(rest)}`;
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

/** Event keys that embed a name: `work.*:APP:WORK_ID` and `handoff.ready:ID:ROLE`. */
export function renameKey(renames: Renames, event: Pick<StoredEvent, "key" | "kind">): string {
  const { key, kind } = event;
  if (kind.startsWith("work.") && key.startsWith(`${kind}:`)) {
    const rest = key.slice(kind.length + 1);
    const at = rest.indexOf(":");
    return at <= 0 ? key : `${kind}:${renames.app(rest.slice(0, at))}${rest.slice(at)}`;
  }
  if (kind === "handoff.ready" && key.startsWith("handoff.ready:")) {
    const at = key.indexOf(":", "handoff.ready:".length);
    return at < 0 ? key : `${key.slice(0, at + 1)}${renames.role(key.slice(at + 1))}`;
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
