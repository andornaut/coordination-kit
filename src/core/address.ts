// Projects, roles and the one address shape that names them: `PROJECT` (every role of the project)
// or `PROJECT/ROLE` (one role). A single-recipient command (`msg send --to`, `session join`) takes
// `PROJECT` as the project's default role. A single-role project's one role is addressed, and
// stored, as `PROJECT`. A one-off session of a role has the role's stored address plus `/task-N` for a
// task, or plus `/WORK_ID` for a work item. That address exists only while the session is registered.
// Project IDs and role names are slugs.
import { WORK_ID_SOURCE } from "./ids.ts";
import { MAX_ID } from "./limits.ts";

/** The accepted characters of a project ID or role name, for validation diagnostics. */
export const SLUG_FORM = "lowercase letters, digits, dashes and underscores";

/** A project ID or role name: lowercase letters, digits, dashes and underscores, at most MAX_ID. */
const SLUG_PATTERN = new RegExp(`^[a-z0-9][a-z0-9_-]{0,${MAX_ID - 1}}$`);

/** The unanchored source of a slug, for patterns that embed one. */
export const SLUG = SLUG_PATTERN.source.slice(1, -1);
const TASK_SOURCE = "task-[0-9]+";
/** The last part of the address of a one-off session, which no role may have as its name. */
const ONE_OFF_SOURCE = `(?:${TASK_SOURCE}|${WORK_ID_SOURCE})`;
const TASK_NAME = new RegExp(`^${TASK_SOURCE}$`);
const ONE_OFF_NAME = new RegExp(`^${ONE_OFF_SOURCE}$`);
const ONE_OFF_END = new RegExp(`/(${ONE_OFF_SOURCE})$`);
/** The unanchored source of an address, and so of a well-formed address. */
export const ADDRESS_FORM = `${SLUG}(?:/${SLUG})?(?:/${ONE_OFF_SOURCE})?`;
/** A stored address: a project ID for a single-role project, else `PROJECT/ROLE`, or its one-off session. */
export const ADDRESS_PATTERN = new RegExp(`^${ADDRESS_FORM}$`);

/** The caller without a session: the human operator at a plain shell. */
export const OPERATOR = "coordination-kit/operator";
/** The sender of the reports Coordination Kit stores itself: a reserved role of its own project. */
export const WATCHDOG = "coordination-kit/watchdog";
/**
 * The stored sender of a message from a session of another workspace, whose role and root the
 * message records beside it, so no reader takes that role for one of this root. Also that of a
 * session without a known role, in any workspace or none.
 */
export const ELSEWHERE = "coordination-kit/workspace";

/**
 * The sender for a reader: a role of this root, or a role of another workspace or a session without one.
 */
export function senderName({
  from,
  fromRoot,
}: {
  readonly from: string;
  readonly fromRoot: string | null;
}): string {
  const name = from === ELSEWHERE ? "session without a known role" : from;
  return fromRoot === null ? name : `${name} in ${fromRoot}`;
}

/**
 * Reserved identities are roles of the coordination-kit project. No project may declare, bind or
 * send as them, and `coordination-kit` alone addresses only that project's configured roles.
 */
export const RESERVED_ADDRESSES: readonly string[] = [ELSEWHERE, OPERATOR, WATCHDOG];

/**
 * A bad address: `malformed` when the value is not `PROJECT` or `PROJECT/ROLE` (a usage error),
 * `unknown` when it is well formed but names no configured role (a refusal).
 */
export class AddressError extends Error {
  readonly kind: "malformed" | "unknown";

  constructor(message: string, kind: "malformed" | "unknown" = "malformed") {
    super(message);
    this.name = "AddressError";
    this.kind = kind;
  }
}

/** True for an address that is not well formed, which every command treats as a usage error. */
export function isMalformedAddress(error: unknown): error is AddressError {
  return error instanceof AddressError && error.kind === "malformed";
}

/** Whether `name` is `task-N`, which never names a work item in an address. */
export const isTaskName = (name: string): boolean => TASK_NAME.test(name);

/** Whether a role may not be named `name`, because the addresses of one-off sessions end so. */
export const isOneOffName = (name: string): boolean => ONE_OFF_NAME.test(name);

/** Whether `address` is that of a one-off session. */
export const isOneOff = (address: string): boolean => ONE_OFF_END.test(address);

/** The address of the role that `address` names, or whose one-off session it names. */
export const roleOf = (address: string): string => address.replace(ONE_OFF_END, "");

/** A work item as every text names it. */
export const itemName = (project: string, id: string): string => `${project}:${id}`;

/** The `PROJECT:WORK_ID` item that the one-off session at `address` was started for, if any. */
export function itemOf(address: string): string | undefined {
  const { oneOff, project } = splitAddress(address);
  return oneOff === undefined || isTaskName(oneOff) ? undefined : itemName(project, oneOff);
}

/** The base of a one-off session: `base`, that of its role, and `oneOff`, or a work ID alone when it begins so. */
export const oneOffBase = (base: string, oneOff: string): string =>
  !isTaskName(oneOff) && oneOff.startsWith(`${base}-`) ? oneOff : `${base}-${oneOff}`;

/** Why `value` is not a slug, or null when it is. */
export function slugProblem(value: string): string | null {
  if (SLUG_PATTERN.test(value)) {
    return null;
  }
  if (value === "") {
    return "is empty";
  }
  if (value.length > MAX_ID) {
    return `is longer than ${MAX_ID} characters`;
  }
  if (/\s/.test(value)) {
    return "contains whitespace";
  }
  if (value.includes("/")) {
    return "contains a slash";
  }
  if (/[A-Z]/.test(value)) {
    return "contains an uppercase letter";
  }
  if (/^[-_]/.test(value)) {
    return "starts with a dash or underscore";
  }
  return "may contain only lowercase letters, digits, dashes and underscores";
}

export interface Address {
  readonly project: string;
  /** The named role, or null for `PROJECT` alone or with a one-off session. */
  readonly role: string | null;
  /** The last part of the address of a one-off session: `task-N` or a work ID. */
  readonly oneOff?: string;
}

/**
 * Parse `PROJECT` or `PROJECT/ROLE`, or either with `/task-N` or `/WORK_ID`. A malformed AddressError names the bad
 * part, not its value.
 */
export function parseAddress(value: string): Address {
  const form = "address must be PROJECT or PROJECT/ROLE";
  const parts = roleOf(value).split("/");
  if (parts.length > 2) {
    throw new AddressError(form);
  }
  const [project, role] = parts as [string, string | undefined];
  const projectProblem = slugProblem(project);
  if (projectProblem !== null) {
    throw new AddressError(`${form}: project ID ${projectProblem}`);
  }
  const { oneOff } = splitAddress(value);
  const named = oneOff === undefined ? {} : { oneOff };
  if (role === undefined) {
    return { project, role: null, ...named };
  }
  const roleProblem = slugProblem(role);
  if (roleProblem !== null) {
    throw new AddressError(`${form}: role ${roleProblem}`);
  }
  return { project, role, ...named };
}

/** The configured roles of one project, as stored addresses. */
export interface ProjectRoles {
  /** Role keys: `[PROJECT]` for a single-role project, else `PROJECT/ROLE` for each role. */
  readonly roles: readonly string[];
  /** The address a single-recipient `PROJECT` resolves to: the configured one, or the sole role. */
  readonly defaultRole: string;
}

/** The project, role name and one-off part of a stored address. */
export function splitAddress(key: string): Address {
  const oneOff = ONE_OFF_END.exec(key)?.[1];
  const role = roleOf(key);
  const at = role.indexOf("/");
  return {
    ...(at < 0
      ? { project: role, role: null }
      : { project: role.slice(0, at), role: role.slice(at + 1) }),
    ...(oneOff === undefined ? {} : { oneOff }),
  };
}

/**
 * What identifies a session for a reader: a role has at most one session of each harness. The name
 * of a session in the registry is an internal key.
 */
export interface SessionIdentity {
  readonly address: string;
  readonly harness: string;
}

/** A session as texts show it, such as `ada/art (codex)`. */
export const sessionLabel = ({ address, harness }: SessionIdentity): string =>
  `${address} (${harness})`;

/**
 * How texts show the session that has a key of `sessions`. A session that left its role shows as
 * its key, all that the record of it holds.
 */
export function sessionNamer(
  sessions: readonly (SessionIdentity & { readonly name: string })[],
): (name: string) => string {
  return (name) => {
    const session = sessions.find((entry) => entry.name === name);
    return session === undefined ? name : sessionLabel(session);
  };
}

/** The arguments that name a session on a command line. */
export const sessionArgs = ({ address, harness }: SessionIdentity): string =>
  `${address} --harness ${harness}`;

/**
 * Why `address`, which is well formed, names none of `roles`, the configured roles, and what to
 * give instead.
 */
export function unknownAddress(address: string, roles: readonly string[]): string {
  const { project, role } = splitAddress(address);
  if (isOneOff(address)) {
    return `there is no one-off session ${address}; session list prints those that are open`;
  }
  const own = roles.filter((key) => splitAddress(key).project === project);
  if (own.length === 0) {
    return `there is no project ${project}; session list prints the addresses`;
  }
  return own[0] === project
    ? `project ${project} has a single role; address it as ${project}`
    : `project ${project} has no role ${role}; it has ${own.join(", ")}`;
}

/** Why `name`, given for a project, names none. */
export function unknownProject(name: string): string {
  const { project, role } = splitAddress(name);
  return role === null
    ? `there is no project ${name}; session list prints the projects`
    : `${name} is an address of one role; give the project alone, ${project}`;
}

/** Why `name` names no session. */
export function unknownSession(name: string): string {
  return `there is no session ${name}; session list prints the sessions`;
}

/**
 * The addresses an address targets: `PROJECT` is every role of the project, `PROJECT/ROLE` that one
 * role. `PROJECT/task-N` and `PROJECT/WORK_ID` are one-off sessions of the default role, which may have
 * ended. Throws a malformed AddressError for a bad value and an unknown one for an unknown project or
 * role.
 */
export function resolveTargets(
  projects: Readonly<Record<string, ProjectRoles>>,
  address: string,
): string[] {
  const { oneOff, project, role } = parseAddress(address);
  const unknown = () => {
    const roles = Object.values(projects).flatMap((entry) => entry.roles);
    return new AddressError(unknownAddress(address, roles), "unknown");
  };
  if (!Object.hasOwn(projects, project)) {
    throw unknown();
  }
  const entry = projects[project]!;
  if (role === null && oneOff === undefined) {
    return [...entry.roles];
  }
  const key = role === null ? entry.defaultRole : `${project}/${role}`;
  if (!entry.roles.includes(key)) {
    throw unknown();
  }
  return [oneOff === undefined ? key : `${key}/${oneOff}`];
}

/** The distinct addresses a list of addresses targets, in the order given. */
export function resolveTargetList(
  projects: Readonly<Record<string, ProjectRoles>>,
  addresses: readonly string[],
): string[] {
  return [...new Set(addresses.flatMap((address) => resolveTargets(projects, address)))];
}

/**
 * The one role a value names, such as a recipient, a sender or an owner: `PROJECT/ROLE`, or for
 * `PROJECT` the project's default role, which is the only role of a single-role project. Throws
 * like `resolveTargets`.
 */
export function resolveRecipient(
  projects: Readonly<Record<string, ProjectRoles>>,
  address: string,
): string {
  const [role] = resolveTargets(projects, address);
  const { oneOff, project, role: named } = parseAddress(address);
  return named === null && oneOff === undefined ? projects[project]!.defaultRole : role!;
}
