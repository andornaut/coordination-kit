// History under a renamed project or role reads under its current name. The journal keeps the names
// it recorded, and `project rename` and `role rename` record each rename as a `name.renamed` event,
// with the sessions whose names it changed. Each read maps the structured fields that name a
// project, a role, a session or a work item through the renames recorded after the event. Free
// text, bodies and evidence stay as recorded.
import { projectKey } from "../registry/store.ts";
import type { ProjectionIndex } from "./projectionIndex.ts";
import { recordedRename, RENAME_KIND } from "./recorded.ts";
import type { Json, JsonObject, StoredEvent } from "./types.ts";

/** A session name and the name a rename gives it. */
export interface SessionMove {
  readonly from: string;
  readonly to: string;
}

/** One rename: a project ID with its addresses, or one address, and the sessions it renamed. */
export interface RenameStep {
  readonly kind: "project" | "role";
  readonly from: string;
  readonly to: string;
  readonly sessions?: readonly SessionMove[];
}

/**
 * KEY under the rename: a role maps only itself; a project maps itself and its `PROJECT/ROLE` keys.
 */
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
    (kind === "project" || kind === "role") &&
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

const sameStep = (a: RenameStep, b: RenameStep) =>
  a.kind === b.kind && a.from === b.from && a.to === b.to;

/**
 * The journal key of a rename: one per former and current name, and for a rename that `earlier`
 * recorded already, as when a project gets a second role again, one per repeat.
 */
export function renameEventKey(step: RenameStep, earlier: readonly RenameStep[] = []): string {
  const repeats = earlier.filter((each) => sameStep(each, step)).length;
  const key = `${RENAME_KIND}:${recordedRename(step.kind)}:${step.from}:${step.to}`;
  return repeats === 0 ? key : `${key}:${repeats + 1}`;
}

/** Whether `steps` record `step`, and none after it gave its former name to something again. */
export function renameRecorded(steps: readonly RenameStep[], step: RenameStep): boolean {
  const last = steps.findLastIndex((each) => sameStep(each, step));
  return last !== -1 && !steps.slice(last + 1).some(({ to }) => to === step.from);
}

/**
 * The role address that the only role of PROJECT had until `role remove` left it alone, under the
 * project's current ID, or undefined when it had none.
 */
export function formerRole(steps: readonly RenameStep[], project: string): string | undefined {
  const current = (name: string, at: number) =>
    steps
      .slice(at + 1)
      .reduce((key, step) => (step.kind === "project" ? renamedKey(step, key) : key), name);
  const last = steps.findLastIndex(
    ({ from, kind, to }, at) =>
      kind === "role" && [from, to].some((name) => current(name, at) === project),
  );
  const step = steps[last];
  return step !== undefined && current(step.to, last) === project
    ? current(step.from, last)
    : undefined;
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

  /**
   * The current name of any recorded one, without the time of its record. A name that a rename gave
   * back is mapped by the later steps only, so a name in use stays.
   */
  current(): Renames | undefined {
    const all = this.at(0);
    const steps = this.steps();
    const gives = ({ kind, to }: RenameStep, name: string) =>
      kind === "role" ? name === to : projectKey(to, name);
    return (
      all && {
        ...all,
        address: (name) =>
          steps
            .slice(steps.findLastIndex((step) => gives(step, name)) + 1)
            .reduce((current, step) => renamedKey(step, current), name),
      }
    );
  }

  /** The renames an event recorded at `seq` reads under. */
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
            address: (name: string) =>
              later.reduce((current, step) => renamedKey(step, current), name),
            project: (name: string) =>
              later.reduce(
                (current, step) =>
                  step.kind === "project" && current === step.from ? step.to : current,
                name,
              ),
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

/** The current name of a recorded project ID, address or session name. */
export interface Renames {
  readonly project: (name: string) => string;
  readonly address: (name: string) => string;
  readonly session: (name: string) => string;
}

/** Fields whose string value is an address. */
const ADDRESS_FIELDS = new Set(["blockOwner", "by", "owner", "address"]);

/** Fields whose string value is a project ID. */
const PROJECT_FIELDS = new Set(["project", "repository"]);

/** Fields whose string value is a work reference, `PROJECT:WORK_ID`. */
const WORK_FIELDS = new Set(["item", "parent", "work"]);

/** Fields whose string value is a session name. */
const SESSION_FIELDS = new Set(["bySession", "lead", "session"]);

/** Arrays of addresses, or of objects with an `address`. */
const ADDRESS_LISTS = new Set(["roles"]);

/** `PROJECT:WORK_ID[,PROJECT:WORK_ID...]` with each project mapped; a bare ID is unchanged. */
function workRefs(renames: Renames, value: string): string {
  return value
    .split(",")
    .map((ref) => {
      const at = ref.indexOf(":");
      return at <= 0 ? ref : `${renames.project(ref.slice(0, at))}${ref.slice(at)}`;
    })
    .join(",");
}

function text(renames: Renames, field: string, value: string, messageEndpoint: boolean): string {
  if (ADDRESS_FIELDS.has(field) || (messageEndpoint && (field === "from" || field === "to"))) {
    return field === "by" && value === "user" ? value : renames.address(value);
  }
  if (PROJECT_FIELDS.has(field)) {
    return renames.project(value);
  }
  if (WORK_FIELDS.has(field)) {
    return workRefs(renames, value);
  }
  if (SESSION_FIELDS.has(field)) {
    return renames.session(value);
  }
  return value;
}

function mapJson(renames: Renames, value: Json, field: string, endpoints: boolean): Json {
  if (typeof value === "string") {
    return text(renames, field, value, endpoints);
  }
  if (Array.isArray(value)) {
    const item = ADDRESS_LISTS.has(field) ? "address" : field;
    return mapList(renames, value, item, endpoints);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  return mapObject(renames, value as JsonObject, false);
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

/** A link to a work item, or a transfer of a release before 27.0.0, names it in `ref`. */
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

/** Event keys that embed a name: `work.*:PROJECT:WORK_ID`. */
function renameKey(renames: Renames, event: Pick<StoredEvent, "key" | "kind">): string {
  const { key, kind } = event;
  if (kind.startsWith("work.") && key.startsWith(`${kind}:`)) {
    const rest = key.slice(kind.length + 1);
    const at = rest.indexOf(":");
    return at <= 0 ? key : `${kind}:${renames.project(rest.slice(0, at))}${rest.slice(at)}`;
  }
  return key;
}

/** The event as it reads under current names, or the same object when nothing changes. */
export function renameEvent(renames: Renames, event: StoredEvent): StoredEvent {
  const address = event.actor.address === null ? null : renames.address(event.actor.address);
  const payload = renamePayload(renames, event.kind, event.payload);
  const key = renameKey(renames, event);
  if (address === event.actor.address && payload === event.payload && key === event.key) {
    return event;
  }
  return {
    ...event,
    actor: address === event.actor.address ? event.actor : { ...event.actor, address },
    key,
    payload,
  };
}

/** The projection columns that name the role, or the repository, a row belongs to. */
const OWNER_COLUMNS = {
  messages: ["to_address"],
  questions: ["address"],
  sessions: ["address"],
  work: ["owner", "repository"],
};

/**
 * Whether `name`, a project with its roles or one role, owns a projection row: work records,
 * questions, received messages or sessions. A name only ever used as a declared sender owns none.
 */
export function ownsProjectionRows(
  index: ProjectionIndex,
  kind: "project" | "role",
  name: string,
): boolean {
  const named = (value: unknown) =>
    typeof value === "string" && (kind === "project" ? projectKey(name, value) : value === name);
  return Object.entries(OWNER_COLUMNS).some(([table, keys]) =>
    index.rows(table).some((row) => keys.some((key) => named(row[key]))),
  );
}
