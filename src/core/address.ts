// Apps, crews and the one address shape that names them: `APP` (every crew of the app) or
// `APP/CREW` (one crew). A single-recipient command (`msg send --to`, `crew join`) takes `APP` only
// for a single-crew app, or with `--default-crew` for the app's default crew. A single-crew app's one
// crew is addressed, and stored, as `APP`. App IDs and crew names are slugs.

/** An app ID or crew name: lowercase letters, digits, dashes and underscores, at most 64. */
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** The unanchored source of a slug, for patterns that embed one. */
export const SLUG = SLUG_PATTERN.source.slice(1, -1);
/** The unanchored source of a crew key, and so of a well-formed address. */
export const CREW_KEY = `${SLUG}(?:/${SLUG})?`;
/** A stored crew key: an app ID for a single-crew app, else `APP/CREW`. */
export const CREW_KEY_PATTERN = new RegExp(`^${CREW_KEY}$`);

/** The caller without a session: the human operator at a plain shell. */
export const OPERATOR = "coordination-kit/operator";
/** The sender of the reports Coordination Kit stores itself: a reserved crew of its own app. */
export const WATCHDOG = "coordination-kit/watchdog";
/**
 * The stored sender of a message from a session of another workspace, whose crew and root the
 * message records beside it, so no reader takes that crew for one of this root.
 */
export const ELSEWHERE = "coordination-kit/workspace";

/** The sender for a reader: a crew of this root, or a crew or unknown session of another workspace. */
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
 * Reserved identities are crews of the coordination-kit app. No app may declare, bind or send as
 * them, and `coordination-kit` alone addresses only that app's configured crews.
 */
export const RESERVED_CREWS: readonly string[] = [ELSEWHERE, OPERATOR, WATCHDOG];

/**
 * A bad address: `malformed` when the value is not `APP` or `APP/CREW` (a usage error), `unknown`
 * when it is well formed but names no configured crew, `ambiguous` when one recipient is needed
 * and `APP` names several crews (both refusals).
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
  /** The named crew, or null for a bare `APP`. */
  readonly crew: string | null;
}

/** Parse `APP` or `APP/CREW`. Throws a malformed AddressError naming the bad value. */
export function parseAddress(value: string): Address {
  const parts = value.split("/");
  if (parts.length > 2) {
    throw new AddressError(`address ${JSON.stringify(value)} must be APP or APP/CREW`);
  }
  const [app, crew] = parts as [string, string | undefined];
  const appProblem = slugProblem(app);
  if (appProblem !== null) {
    throw new AddressError(`app ID ${JSON.stringify(app)} in address ${value} ${appProblem}`);
  }
  if (crew === undefined) {
    return { app, crew: null };
  }
  const crewProblem = slugProblem(crew);
  if (crewProblem !== null) {
    throw new AddressError(`crew ${JSON.stringify(crew)} in address ${value} ${crewProblem}`);
  }
  return { app, crew };
}

/** The configured crews of one app, as stored crew keys. */
export interface AppCrews {
  /** Crew keys: `[APP]` for a single-crew app, else `APP/CREW` for each crew. */
  readonly crews: readonly string[];
  /** The crew key a single-recipient `APP` resolves to: the configured one, or the sole crew. */
  readonly defaultCrew: string;
}

/** True for an app with only its unnamed crew, whose crew key is the app ID. */
export function singleCrew(app: string, entry: AppCrews): boolean {
  return entry.crews.length === 1 && entry.crews[0] === app;
}

/** The app and crew name of a stored crew key. */
export function splitCrewKey(key: string): { readonly app: string; readonly crew: string | null } {
  const at = key.indexOf("/");
  return at < 0 ? { app: key, crew: null } : { app: key.slice(0, at), crew: key.slice(at + 1) };
}

/**
 * The crew keys an address targets: `APP` is every crew of the app, `APP/CREW` that one crew.
 * Throws a malformed AddressError for a bad value and an unknown one for an unknown app or crew.
 */
export function resolveTargets(
  apps: Readonly<Record<string, AppCrews>>,
  address: string,
): string[] {
  const { app, crew } = parseAddress(address);
  if (!Object.hasOwn(apps, app)) {
    throw new AddressError(`unknown app: ${app}`, "unknown");
  }
  const entry = apps[app]!;
  if (crew === null) {
    return [...entry.crews];
  }
  if (singleCrew(app, entry)) {
    throw new AddressError(`app ${app} has a single crew; address it as ${app}`, "unknown");
  }
  const key = `${app}/${crew}`;
  if (!entry.crews.includes(key)) {
    throw new AddressError(`app ${app} has no crew ${crew}`, "unknown");
  }
  return [key];
}

/** The distinct crew keys a list of addresses targets, in the order given. */
export function resolveTargetList(
  apps: Readonly<Record<string, AppCrews>>,
  addresses: readonly string[],
): string[] {
  return [...new Set(addresses.flatMap((address) => resolveTargets(apps, address)))];
}

/**
 * The one recipient of `msg send --to` and `crew join`: `APP/CREW`, `APP` of a single-crew app, or
 * with `defaultCrew` the default crew of `APP`. Throws like `resolveTargets`; `APP` of an app with
 * several crews without `defaultCrew` is `ambiguous`, and `defaultCrew` with `APP/CREW` is
 * `malformed`.
 */
export function resolveRecipient(
  apps: Readonly<Record<string, AppCrews>>,
  address: string,
  options: { readonly defaultCrew?: boolean } = {},
): string {
  const crews = resolveTargets(apps, address);
  const { app, crew } = parseAddress(address);
  if (options.defaultCrew === true) {
    if (crew !== null) {
      throw new AddressError(`--default-crew needs APP, not ${address}`);
    }
    return apps[app]!.defaultCrew;
  }
  if (crews.length !== 1) {
    throw new AddressError(`address one crew as ${app}/CREW or use --default-crew`, "ambiguous");
  }
  return crews[0]!;
}

/**
 * The one crew key an address targets, where a value must name exactly one crew (an owner or a
 * sender): `APP/CREW`, or `APP` of a single-crew app. Throws like
 * `resolveTargets`, and an unknown AddressError for `APP` of an app with several crews.
 */
export function resolveSingleCrew(
  apps: Readonly<Record<string, AppCrews>>,
  address: string,
): string {
  const crews = resolveTargets(apps, address);
  if (crews.length !== 1) {
    throw new AddressError(
      `app ${address} has several crews; address one as ${address}/CREW`,
      "unknown",
    );
  }
  return crews[0]!;
}
