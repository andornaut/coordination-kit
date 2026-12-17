// Apps, roles and the one address shape that names them: `APP` (every role of the app) or
// `APP/ROLE` (one role). A single-recipient command (`msg send --to`, `join`) takes `APP` only for
// a single-role app, or with `--default-role` for the app's default role. A single-role app's one
// role is addressed, and stored, as `APP`. App IDs and role names are slugs.

/** An app ID or role name: lowercase letters, digits, dashes and underscores, at most 64. */
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** The unanchored source of a slug, for patterns that embed one. */
export const SLUG = SLUG_PATTERN.source.slice(1, -1);
/** The unanchored source of a role key, and so of a well-formed address. */
export const ROLE_KEY = `${SLUG}(?:/${SLUG})?`;
/** A stored role key: an app ID for a single-role app, else `APP/ROLE`. */
export const ROLE_KEY_PATTERN = new RegExp(`^${ROLE_KEY}$`);

/** The caller without a session: the human operator at a plain shell. */
export const OPERATOR = "coordination-kit/operator";
/** The sender of the reports Coordination Kit stores itself: a reserved role of its own app. */
export const WATCHDOG = "coordination-kit/watchdog";
/**
 * Reserved identities are roles of the coordination-kit app. No app may declare, bind or send as
 * them, and `coordination-kit` alone addresses only that app's configured roles.
 */
export const RESERVED_ROLES: readonly string[] = [OPERATOR, WATCHDOG];

/**
 * A bad address: `malformed` when the value is not `APP` or `APP/ROLE` (a usage error), `unknown`
 * when it is well formed but names no configured role, `ambiguous` when one recipient is needed
 * and `APP` names several roles (both refusals).
 */
export class AddressError extends Error {
  readonly kind: "ambiguous" | "malformed" | "unknown";

  constructor(message: string, kind: "ambiguous" | "malformed" | "unknown" = "malformed") {
    super(message);
    this.name = "AddressError";
    this.kind = kind;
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
  readonly app: string;
  /** The named role, or null for a bare `APP`. */
  readonly role: string | null;
}

/** Parse `APP` or `APP/ROLE`. Throws a malformed AddressError naming the bad value. */
export function parseAddress(value: string): Address {
  const parts = value.split("/");
  if (parts.length > 2) {
    throw new AddressError(`address ${JSON.stringify(value)} must be APP or APP/ROLE`);
  }
  const [app, role] = parts as [string, string | undefined];
  const appProblem = slugProblem(app);
  if (appProblem !== null) {
    throw new AddressError(`app ID ${JSON.stringify(app)} in address ${value} ${appProblem}`);
  }
  if (role === undefined) {
    return { app, role: null };
  }
  const roleProblem = slugProblem(role);
  if (roleProblem !== null) {
    throw new AddressError(`role ${JSON.stringify(role)} in address ${value} ${roleProblem}`);
  }
  return { app, role };
}

/** The configured roles of one app, as stored role keys. */
export interface AppRoles {
  /** Role keys: `[APP]` for a single-role app, else `APP/ROLE` for each role. */
  readonly roles: readonly string[];
  /** The role key a single-recipient `APP` resolves to: the configured one, or the sole role. */
  readonly defaultRole: string;
}

/** True for an app with only its unnamed role, whose role key is the app ID. */
export function singleRole(app: string, entry: AppRoles): boolean {
  return entry.roles.length === 1 && entry.roles[0] === app;
}

/** The app and role name of a stored role key. */
export function splitRoleKey(key: string): { readonly app: string; readonly role: string | null } {
  const at = key.indexOf("/");
  return at < 0 ? { app: key, role: null } : { app: key.slice(0, at), role: key.slice(at + 1) };
}

/**
 * The role keys an address targets: `APP` is every role of the app, `APP/ROLE` that one role.
 * Throws a malformed AddressError for a bad value and an unknown one for an unknown app or role.
 */
export function resolveTargets(
  apps: Readonly<Record<string, AppRoles>>,
  address: string,
): string[] {
  const { app, role } = parseAddress(address);
  if (!Object.hasOwn(apps, app)) {
    throw new AddressError(`unknown app: ${app}`, "unknown");
  }
  const entry = apps[app]!;
  if (role === null) {
    return [...entry.roles];
  }
  if (singleRole(app, entry)) {
    throw new AddressError(`app ${app} has a single role; address it as ${app}`, "unknown");
  }
  const key = `${app}/${role}`;
  if (!entry.roles.includes(key)) {
    throw new AddressError(`app ${app} has no role ${role}`, "unknown");
  }
  return [key];
}

/** The distinct role keys a list of addresses targets, in the order given. */
export function resolveTargetList(
  apps: Readonly<Record<string, AppRoles>>,
  addresses: readonly string[],
): string[] {
  return [...new Set(addresses.flatMap((address) => resolveTargets(apps, address)))];
}

/**
 * The one recipient of `msg send --to` and `join`: `APP/ROLE`, `APP` of a single-role app, or with
 * `defaultRole` the default role of `APP`. Throws like `resolveTargets`; `APP` of an app with
 * several roles without `defaultRole` is `ambiguous`, and `defaultRole` with `APP/ROLE` is
 * `malformed`.
 */
export function resolveRecipient(
  apps: Readonly<Record<string, AppRoles>>,
  address: string,
  options: { readonly defaultRole?: boolean } = {},
): string {
  const roles = resolveTargets(apps, address);
  const { app, role } = parseAddress(address);
  if (options.defaultRole === true) {
    if (role !== null) {
      throw new AddressError(`--default-role needs APP, not ${address}`);
    }
    return apps[app]!.defaultRole;
  }
  if (roles.length !== 1) {
    throw new AddressError(`address one role as ${app}/ROLE or use --default-role`, "ambiguous");
  }
  return roles[0]!;
}

/**
 * The one role key an address targets, where a value must name exactly one role (an owner, a
 * sender, the coordinator): `APP/ROLE`, or `APP` of a single-role app. Throws like
 * `resolveTargets`, and an unknown AddressError for `APP` of an app with several roles.
 */
export function resolveSingleRole(
  apps: Readonly<Record<string, AppRoles>>,
  address: string,
): string {
  const roles = resolveTargets(apps, address);
  if (roles.length !== 1) {
    throw new AddressError(
      `app ${address} has several roles; address one as ${address}/ROLE`,
      "unknown",
    );
  }
  return roles[0]!;
}
