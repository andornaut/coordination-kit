// Addresses as the store verbs take them: `APP` (every crew of the app) or `APP/CREW` (one crew)
// where a command selects crews, the one crew a value names, and the one recipient of
// `msg send --to`, resolved against the configured apps and the registry.
import {
  AddressError,
  OPERATOR,
  parseAddress,
  resolveRecipient,
  resolveSingleCrew,
  resolveTargetList,
  splitCrewKey,
} from "../core/address.ts";
import { type Layout, rootApp } from "../core/configuration/layout.ts";
import { DetailedStoreError, ReasonedStoreError, StoreError } from "./types.ts";

/**
 * Refuse an unknown app or crew with `code` and an ambiguous `APP` with `crew-ambiguous`; rethrow
 * a malformed address as a usage error.
 */
export function refusing<T>(code: string, resolve: () => T): T {
  try {
    return resolve();
  } catch (error) {
    if (error instanceof AddressError && error.kind === "unknown") {
      throw new StoreError(code);
    }
    if (error instanceof AddressError && error.kind === "ambiguous") {
      throw new ReasonedStoreError("crew-ambiguous", error.message);
    }
    throw error;
  }
}

/** The distinct configured crew keys `values` target; an unknown app or crew is `code`. */
export function addressedCrews(
  layout: Pick<Layout, "config">,
  values: readonly string[],
  code: string,
): string[] {
  return refusing(code, () => resolveTargetList(layout.config.apps, values));
}

/** The app of the reserved identities, which only its configured crews may use as a sender. */
const RESERVED_APP = splitCrewKey(OPERATOR).app;

/**
 * The crew keys `msg history ADDRESS` selects. An address of a configured app selects its configured
 * crews, and an unknown crew of it is `code`. Any other well-formed address selects the declared
 * sender label it names.
 */
export function historyCrews(
  layout: Pick<Layout, "config">,
  value: string,
  code: string,
): string[] {
  return Object.hasOwn(layout.config.apps, parseAddress(value).app)
    ? addressedCrews(layout, [value], code)
    : [value];
}

/**
 * The sender `msg send --from` names. An address of a configured app must name one of its
 * configured crews, registered or not: `APP/CREW`, or `APP` of a single-crew app. Any other
 * well-formed address is a declared label, stored as given. The reserved coordination-kit
 * identities are never a sender. Refusals are `code`.
 */
export function senderAddress(layout: Pick<Layout, "config">, value: string, code: string): string {
  const { app } = parseAddress(value);
  if (Object.hasOwn(layout.config.apps, app)) {
    return refusing(code, () => resolveSingleCrew(layout.config.apps, value));
  }
  if (app === RESERVED_APP) {
    throw new StoreError(code);
  }
  return value;
}

/**
 * The one configured crew `value` names: `APP/CREW`, or `APP` of a single-crew app. Anything
 * else, including `APP` of an app with several crews, is refused with `code`.
 */
export function registeredCrew(
  layout: Pick<Layout, "config">,
  value: string,
  code: string,
): string {
  return refusing(code, () => resolveSingleCrew(layout.config.apps, value));
}

/** The one configured recipient crew `value` names; see `resolveRecipient`. */
export function registeredRecipient(
  layout: Pick<Layout, "config">,
  value: string,
  code: string,
  options: { readonly defaultCrew?: boolean } = {},
): string {
  return refusing(code, () => resolveRecipient(layout.config.apps, value, options));
}

/**
 * The recipient of a message from another workspace without `--to`: the default crew, or only
 * crew, of the app at `.`. Without one app there it is `recipient-required`, naming the crews.
 */
export function rootRecipient(layout: Pick<Layout, "config">): string {
  const app = rootApp(layout);
  if (app === null) {
    throw new DetailedStoreError("recipient-required", "no app at the root: give --to", {
      crews: Object.values(layout.config.apps).flatMap(({ crews }) => crews),
    });
  }
  return layout.config.apps[app]!.defaultCrew;
}
