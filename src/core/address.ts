// Apps, roles and the one address shape that names them: `APP`, `APP/ROLE`, or `APP/*` where a
// command selects every role of an app. App IDs and role names are slugs.

/** An app ID or role name: lowercase letters, digits, dashes and underscores, at most 64. */
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** The unanchored source of a slug, for patterns that embed one. */
export const SLUG = SLUG_PATTERN.source.slice(1, -1);
/** The unanchored source of a role key, and so of a well-formed address without `/*`. */
export const ROLE_KEY = `${SLUG}(?:/${SLUG})?`;
/** A stored role key: an app ID for a single-role app, else `APP/ROLE`. */
export const ROLE_KEY_PATTERN = new RegExp(`^${ROLE_KEY}$`);

/** The caller without a session: the human operator at a plain shell. */
export const OPERATOR = "coordination-kit/operator";
/** The sender of the reports Coordination Kit stores itself: a reserved role of its own app. */
export const WATCHDOG = "coordination-kit/watchdog";
/**
 * Reserved identities are roles of the coordination-kit app. No app may declare, bind or send as
 * them; `coordination-kit` alone still addresses that app's own default role.
 */
export const RESERVED_ROLES: readonly string[] = [OPERATOR, WATCHDOG];

/**
 * A bad address: `malformed` when the value is not `APP`, `APP/ROLE` or an allowed `APP/*` (a usage
 * error), `unknown` when it is well formed but names no configured role (a refusal).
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
  /** The named role, `*` for every role, or null for the app's default role. */
  readonly role: string | null;
}

/** Parse `APP`, `APP/ROLE` or, with `all`, `APP/*`. Throws AddressError naming the bad value. */
export function parseAddress(value: string, options: { readonly all?: boolean } = {}): Address {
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
  if (role === "*" && options.all === true) {
    return { app, role: "*" };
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
  /** The role key `APP` alone addresses, or null when the app declares none. */
  readonly defaultRole: string | null;
}

/** True for an app with only its unnamed default role. */
export function singleRole(app: string, entry: AppRoles): boolean {
  return entry.roles.length === 1 && entry.roles[0] === app;
}

/** The app and role name of a stored role key. */
export function splitRoleKey(key: string): { readonly app: string; readonly role: string | null } {
  const at = key.indexOf("/");
  return at < 0 ? { app: key, role: null } : { app: key.slice(0, at), role: key.slice(at + 1) };
}

/**
 * Resolve one address to role keys: `APP` to the default role, `APP/ROLE` to that role and, when
 * allowed, `APP/*` to every role of the app. Throws a malformed AddressError for a bad value, and
 * an unknown one for an unknown app or role, or for `APP` alone when an app with several roles
 * declares no default.
 */
export function resolveAddress(
  apps: Readonly<Record<string, AppRoles>>,
  value: string,
  options: { readonly all?: boolean } = {},
): string[] {
  const { app, role } = parseAddress(value, options);
  if (!Object.hasOwn(apps, app)) {
    throw new AddressError(`unknown app: ${app}`, "unknown");
  }
  const entry = apps[app]!;
  if (role === null) {
    if (entry.defaultRole === null) {
      throw new AddressError(
        `app ${app} has several roles and no defaultRole; address one as ${app}/ROLE`,
        "unknown",
      );
    }
    return [entry.defaultRole];
  }
  if (role === "*") {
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

/** Resolve addresses to distinct role keys in the order given. */
export function resolveAddresses(
  apps: Readonly<Record<string, AppRoles>>,
  values: readonly string[],
  options: { readonly all?: boolean } = {},
): string[] {
  return [...new Set(values.flatMap((value) => resolveAddress(apps, value, options)))];
}
