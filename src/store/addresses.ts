// Addresses as the store verbs take them: `PROJECT` (every role of the project) or `PROJECT/ROLE`
// (one role) where a command selects roles, and the one role a value names, `PROJECT` being its
// project's default role, resolved against the configured projects and the registry.
import {
  AddressError,
  OPERATOR,
  parseAddress,
  resolveRecipient,
  resolveTargetList,
  splitAddress,
} from "../core/address.ts";
import { type Layout, rootProject } from "../core/configuration/layout.ts";
import type { Harness, Registry, SessionRecord } from "../registry/schema.ts";
import { sessionOnHarness } from "../registry/sessions.ts";
import { DetailedStoreError, ReasonedStoreError, StoreError } from "./types.ts";

/**
 * Refuse an unknown project or role with `code` and the address as its reason; rethrow a malformed
 * address as a usage error.
 */
function refusing<T>(code: string, resolve: () => T): T {
  try {
    return resolve();
  } catch (error) {
    if (error instanceof AddressError && error.kind === "unknown") {
      throw new ReasonedStoreError(code, error.address);
    }
    throw error;
  }
}

/** The distinct configured addresses `values` target; an unknown project or role is `code`. */
export function selectedRoles(
  layout: Pick<Layout, "config">,
  values: readonly string[],
  code: string,
): string[] {
  return refusing(code, () => resolveTargetList(layout.config.projects, values));
}

/** The project of the reserved identities, which only its configured roles may use as a sender. */
const RESERVED_PROJECT = splitAddress(OPERATOR).project;

/**
 * The addresses `msg history ADDRESS` selects. An address of a configured project selects its
 * configured roles, and an unknown role of it is `code`. Any other well-formed address selects the
 * declared sender label it names.
 */
export function historyAddresses(
  layout: Pick<Layout, "config">,
  value: string,
  code: string,
): string[] {
  return Object.hasOwn(layout.config.projects, parseAddress(value).project)
    ? selectedRoles(layout, [value], code)
    : [value];
}

/**
 * The sender `msg send --from` names. An address of a configured project must name one of its
 * configured roles, registered or not: `PROJECT/ROLE`, or `PROJECT` for its default role. Any other
 * well-formed address is a declared label, stored as given. The reserved coordination-kit
 * identities are never a sender. Refusals are `code`.
 */
export function senderAddress(layout: Pick<Layout, "config">, value: string, code: string): string {
  const { project } = parseAddress(value);
  if (Object.hasOwn(layout.config.projects, project)) {
    return refusing(code, () => resolveRecipient(layout.config.projects, value));
  }
  if (project === RESERVED_PROJECT) {
    throw new StoreError(code);
  }
  return value;
}

/** The one configured recipient role `value` names; see `resolveRecipient`. */
export function registeredRecipient(
  layout: Pick<Layout, "config">,
  value: string,
  code: string,
): string {
  return refusing(code, () => resolveRecipient(layout.config.projects, value));
}

/** The one session that a role and a harness name together. */
export function harnessSession(
  registry: Registry,
  address: string,
  harness: Harness,
): SessionRecord {
  const record = sessionOnHarness(registry, address, harness);
  if (record === undefined) {
    throw new ReasonedStoreError("session-missing", `${address} has no ${harness} session`);
  }
  return record;
}

/**
 * The recipient of a message from another workspace without `--to`: the default role, or only role,
 * of the project at `.`. Without one project there it is `recipient-required`, naming the roles.
 */
export function rootRecipient(layout: Pick<Layout, "config">): string {
  const project = rootProject(layout);
  if (project === null) {
    throw new DetailedStoreError("recipient-required", "no project at the root: give --to", {
      roles: Object.values(layout.config.projects).flatMap(({ roles }) => roles),
    });
  }
  return layout.config.projects[project]!.defaultRole;
}
