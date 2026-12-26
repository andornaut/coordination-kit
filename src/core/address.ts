// Projects, roles and the one address shape that names them: `PROJECT` (every role of the project)
// or `PROJECT/ROLE` (one role). A single-recipient command (`msg send --to`, `session join`) takes
// `PROJECT` as the project's default role. A single-role project's one role is addressed, and
// stored, as `PROJECT`. Project IDs and role names are slugs.

/** A project ID or role name: lowercase letters, digits, dashes and underscores, at most 64. */
const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** The unanchored source of a slug, for patterns that embed one. */
export const SLUG = SLUG_PATTERN.source.slice(1, -1);
/** The unanchored source of an address, and so of a well-formed address. */
export const ADDRESS_FORM = `${SLUG}(?:/${SLUG})?`;
/** A stored address: a project ID for a single-role project, else `PROJECT/ROLE`. */
export const ADDRESS_PATTERN = new RegExp(`^${ADDRESS_FORM}$`);

/** The caller without a session: the human operator at a plain shell. */
export const OPERATOR = "coordination-kit/operator";
/** The sender of the reports Coordination Kit stores itself: a reserved role of its own project. */
export const WATCHDOG = "coordination-kit/watchdog";
/**
 * The stored sender of a message from a session of another workspace, whose role and root the
 * message records beside it, so no reader takes that role for one of this root.
 */
export const ELSEWHERE = "coordination-kit/workspace";

/**
 * The sender for a reader: a role of this root, or a role or unknown session of another workspace.
 */
export function senderName({
  from,
  fromRoot,
}: {
  readonly from: string;
  readonly fromRoot: string | null;
}): string {
  const name = from === ELSEWHERE ? "unknown session" : from;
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
  /** The address that names no configured role; "" for a malformed one. */
  readonly address: string;

  constructor(message: string, kind: "malformed" | "unknown" = "malformed", address = "") {
    super(message);
    this.name = "AddressError";
    this.kind = kind;
    this.address = address;
  }
}

/** True for an address that is not well formed, which every command treats as a usage error. */
export function isMalformedAddress(error: unknown): error is AddressError {
  return error instanceof AddressError && error.kind === "malformed";
}

/** Why `value` is not a slug, or null when it is. */
export function slugProblem(value: string): string | null {
  if (SLUG_PATTERN.test(value)) {
    return null;
  }
  if (value === "") {
    return "is empty";
  }
  if (value.length > 64) {
    return "is longer than 64 characters";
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
  /** The named role, or null for a bare `PROJECT`. */
  readonly role: string | null;
}

/** Parse `PROJECT` or `PROJECT/ROLE`. Throws a malformed AddressError naming the bad value. */
export function parseAddress(value: string): Address {
  const parts = value.split("/");
  if (parts.length > 2) {
    throw new AddressError(`address ${JSON.stringify(value)} must be PROJECT or PROJECT/ROLE`);
  }
  const [project, role] = parts as [string, string | undefined];
  const projectProblem = slugProblem(project);
  if (projectProblem !== null) {
    throw new AddressError(
      `project ID ${JSON.stringify(project)} in address ${value} ${projectProblem}`,
    );
  }
  if (role === undefined) {
    return { project, role: null };
  }
  const roleProblem = slugProblem(role);
  if (roleProblem !== null) {
    throw new AddressError(`role ${JSON.stringify(role)} in address ${value} ${roleProblem}`);
  }
  return { project, role };
}

/** The configured roles of one project, as stored addresses. */
export interface ProjectRoles {
  /** Role keys: `[PROJECT]` for a single-role project, else `PROJECT/ROLE` for each role. */
  readonly roles: readonly string[];
  /** The address a single-recipient `PROJECT` resolves to: the configured one, or the sole role. */
  readonly defaultRole: string;
}

/** True for a project with only its unnamed role, whose address is the project ID. */
function singleRole(project: string, entry: ProjectRoles): boolean {
  return entry.roles.length === 1 && entry.roles[0] === project;
}

/** The project and role name of a stored address. */
export function splitAddress(key: string): Address {
  const at = key.indexOf("/");
  return at < 0
    ? { project: key, role: null }
    : { project: key.slice(0, at), role: key.slice(at + 1) };
}

/**
 * The addresses an address targets: `PROJECT` is every role of the project, `PROJECT/ROLE` that one
 * role. Throws a malformed AddressError for a bad value and an unknown one for an unknown project
 * or role.
 */
export function resolveTargets(
  projects: Readonly<Record<string, ProjectRoles>>,
  address: string,
): string[] {
  const { project, role } = parseAddress(address);
  if (!Object.hasOwn(projects, project)) {
    throw new AddressError(`unknown project: ${project}`, "unknown", address);
  }
  const entry = projects[project]!;
  if (role === null) {
    return [...entry.roles];
  }
  if (singleRole(project, entry)) {
    throw new AddressError(
      `project ${project} has a single role; address it as ${project}`,
      "unknown",
      address,
    );
  }
  const key = `${project}/${role}`;
  if (!entry.roles.includes(key)) {
    throw new AddressError(`project ${project} has no role ${role}`, "unknown", address);
  }
  return [key];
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
  const { project, role: named } = parseAddress(address);
  return named === null ? projects[project]!.defaultRole : role!;
}
