// Workspace registry schema version 1, shared by coordination-kit, delivery-kit and the game-sessions skills.
// The skills own every field except operations.*.lastAdoption, reserved for supported resident-adoption recording.
// Registry state records ownership; it never proves activation on its own.
import { RESERVED_ROLES, ROLE_KEY_PATTERN, slugProblem } from "../core/address.ts";
import { roleKeys, type WorkspaceConfig } from "../core/configuration/config.ts";
import { SHA256_HEX } from "../core/ids.ts";
import {
  checkArray,
  checkEnum,
  checkInteger,
  checkMap,
  checkName,
  checkObject,
  checkRelativePath,
  checkString,
  CONVERSATION_ID_PATTERN,
  Issues,
} from "../core/validate.ts";

export const HARNESSES = ["claude", "codex"] as const;
export type Harness = (typeof HARNESSES)[number];

export const TRANSFER_PHASES = ["source-held", "accepted", "active-confirmed"] as const;
export type TransferPhase = (typeof TRANSFER_PHASES)[number];

/**
 * Who wrote an event. `role` and `nativeId` come from the registry fence for CLI writers, or are
 * null for import and maintenance. `worker` is the caller's unverified attribution.
 */
export interface Actor {
  readonly role: string | null;
  readonly nativeId: string | null;
  readonly worker?: string;
}

export interface Activation {
  readonly marker: string;
  /** Path relative to the workspace root. */
  readonly checkpoint?: string;
}

export interface RoleRecord {
  /** Transport override only; activation is recorded separately. */
  readonly harness?: Harness;
  readonly ownership: string;
  readonly branch?: string;
  /** Conversation ID per harness. A harness flip keeps the other harness's IDs. */
  readonly conversations: Readonly<Partial<Record<Harness, string | null>>>;
  readonly phase?: string;
  readonly activation?: Activation;
}

export interface Adoption {
  /** Canonical owner-attested resident audit, required for managed cutover. */
  readonly evidenceRef?: string;
  readonly at: string;
  readonly version: string;
  /** sha256 of the loaded dist/cli.js. */
  readonly cliSha256: string;
  /** Lockfile integrity of the installed package. */
  readonly integrity?: string;
}

export interface Operation {
  /** Role key of the bus operator. */
  readonly busOwner: string;
  readonly activation?: { readonly marker: string };
  readonly lastAdoption?: Adoption;
}

export interface Transfer {
  readonly marker: string;
  readonly from: Harness;
  readonly to: Harness;
  readonly phase: TransferPhase;
  readonly roles: readonly string[];
  readonly checkpoint: string;
}

export interface Registry {
  readonly schema: 1;
  readonly revision: number;
  readonly updatedAt: string;
  readonly harness: Harness;
  readonly host: { readonly nativeProjectId: string; readonly root: string };
  readonly roles: Readonly<Record<string, RoleRecord>>;
  readonly operations: Readonly<Record<string, Operation>>;
  readonly transfers: readonly Transfer[];
}

/** A registry as a mutate callback sees it: a private deep copy it may change in place. */
export type Mutable<T> = { -readonly [K in keyof T]: T[K] extends object ? Mutable<T[K]> : T[K] };
export type RegistryDraft = Mutable<Registry>;

const TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

function checkTimestamp(issues: Issues, at: string, value: unknown): void {
  if (checkString(issues, at, ISO_UTC_PATTERN, value) && Number.isNaN(Date.parse(value))) {
    issues.add(at, "must be a valid UTC timestamp");
  }
}

function checkActivation(issues: Issues, at: string, value: unknown): void {
  if (checkObject(issues, at, { optional: ["checkpoint"], required: ["marker"] }, value)) {
    checkString(issues, `${at}/marker`, TOKEN_PATTERN, value.marker);
    if (value.checkpoint !== undefined) {
      checkRelativePath(issues, `${at}/checkpoint`, value.checkpoint);
    }
  }
}

function checkConversations(issues: Issues, at: string, value: unknown): void {
  if (!checkObject(issues, at, { optional: HARNESSES, required: [] }, value)) {
    return;
  }
  for (const harness of HARNESSES) {
    const id = value[harness];
    if (id !== undefined && id !== null) {
      checkString(issues, `${at}/${harness}`, CONVERSATION_ID_PATTERN, id);
    }
  }
}

/**
 * A role's worktree, which registries before Coordination Kit 20.2 stored. A role has none now: it
 * works in its app's directory (see `roleWorkingDirectory`). A registry that still has the field
 * reads, and the field is dropped on read.
 * CLEANUP (added 2026-12-17): refuse the field in Coordination Kit 21, once every registry has been
 * rewritten by 20.2 or later.
 */
const LEGACY_WORKTREE = "worktree";

/** `registry` without the legacy `worktree` of each role, or `registry` itself when none has one. */
function withoutWorktrees(registry: Registry): Registry {
  const entries = Object.entries(registry.roles);
  if (!entries.some(([, record]) => Object.hasOwn(record, LEGACY_WORKTREE))) {
    return registry;
  }
  const roles = Object.fromEntries(
    entries.map(([key, record]) => {
      const rest: Record<string, unknown> = { ...record };
      delete rest[LEGACY_WORKTREE];
      return [key, rest as unknown as RoleRecord];
    }),
  );
  return { ...registry, roles };
}

/** The edit a pre-3.0 registry needs, reported instead of a bare unknown key. */
const DUTIES_REMOVED = "duties were removed in 3.0.0; remove this field and name roles explicitly";

function checkRole(issues: Issues, at: string, value: unknown): void {
  const shape = {
    optional: ["branch", "phase", "activation", "harness", LEGACY_WORKTREE],
    required: ["ownership", "conversations"],
  };
  if (typeof value === "object" && value !== null && Object.hasOwn(value, "duties")) {
    issues.add(`${at}/duties`, DUTIES_REMOVED);
    const rest: Record<string, unknown> = { ...value };
    delete rest.duties;
    checkRole(issues, at, rest);
    return;
  }
  if (!checkObject(issues, at, shape, value)) {
    return;
  }
  checkString(issues, `${at}/ownership`, TOKEN_PATTERN, value.ownership);
  if (value.branch !== undefined) {
    checkName(issues, `${at}/branch`, /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,128}$/, value.branch);
  }
  checkConversations(issues, `${at}/conversations`, value.conversations);
  if (value.harness !== undefined) {
    checkEnum(issues, `${at}/harness`, HARNESSES, value.harness);
  }
  if (value.phase !== undefined) {
    checkString(issues, `${at}/phase`, TOKEN_PATTERN, value.phase);
  }
  if (value.activation !== undefined) {
    checkActivation(issues, `${at}/activation`, value.activation);
  }
}

function checkOperation(issues: Issues, at: string, value: unknown): void {
  if (
    !checkObject(
      issues,
      at,
      { optional: ["activation", "lastAdoption"], required: ["busOwner"] },
      value,
    )
  ) {
    return;
  }
  checkString(issues, `${at}/busOwner`, ROLE_KEY_PATTERN, value.busOwner);
  if (
    value.activation !== undefined &&
    checkObject(issues, `${at}/activation`, { required: ["marker"] }, value.activation)
  ) {
    checkString(issues, `${at}/activation/marker`, TOKEN_PATTERN, value.activation.marker);
  }
  const adoption = value.lastAdoption;
  const shape = {
    optional: ["integrity", "evidenceRef"],
    required: ["at", "version", "cliSha256"],
  };
  if (adoption !== undefined && checkObject(issues, `${at}/lastAdoption`, shape, adoption)) {
    checkTimestamp(issues, `${at}/lastAdoption/at`, adoption.at);
    checkString(issues, `${at}/lastAdoption/version`, TOKEN_PATTERN, adoption.version);
    checkString(issues, `${at}/lastAdoption/cliSha256`, SHA256_HEX, adoption.cliSha256);
    if (adoption.evidenceRef !== undefined) {
      checkString(
        issues,
        `${at}/lastAdoption/evidenceRef`,
        /^protocol-artifact:[a-f0-9]{64}$/u,
        adoption.evidenceRef,
      );
    }
    if (adoption.integrity !== undefined) {
      checkString(
        issues,
        `${at}/lastAdoption/integrity`,
        /^sha512-[A-Za-z0-9+/]+={0,2}$/,
        adoption.integrity,
      );
    }
  }
}

function checkTransfer(issues: Issues, at: string, value: unknown): void {
  const shape = { required: ["marker", "from", "to", "phase", "roles", "checkpoint"] };
  if (!checkObject(issues, at, shape, value)) {
    return;
  }
  checkString(issues, `${at}/marker`, TOKEN_PATTERN, value.marker);
  checkEnum(issues, `${at}/from`, HARNESSES, value.from);
  checkEnum(issues, `${at}/to`, HARNESSES, value.to);
  checkEnum(issues, `${at}/phase`, TRANSFER_PHASES, value.phase);
  if (checkArray(issues, `${at}/roles`, { nonEmpty: true, unique: true }, value.roles)) {
    value.roles.forEach((role, index) =>
      checkString(issues, `${at}/roles/${index}`, ROLE_KEY_PATTERN, role),
    );
  }
  checkRelativePath(issues, `${at}/checkpoint`, value.checkpoint);
}

function checkStructure(issues: Issues, value: unknown): value is Registry {
  const shape = {
    required: [
      "schema",
      "revision",
      "updatedAt",
      "harness",
      "host",
      "roles",
      "operations",
      "transfers",
    ],
  };
  if (!checkObject(issues, "", shape, value)) {
    return false;
  }
  if (value.schema !== 1) {
    issues.add("/schema", "must be 1");
  }
  checkInteger(issues, "/revision", { min: 0 }, value.revision);
  checkTimestamp(issues, "/updatedAt", value.updatedAt);
  checkEnum(issues, "/harness", HARNESSES, value.harness);
  if (checkObject(issues, "/host", { required: ["nativeProjectId", "root"] }, value.host)) {
    checkString(issues, "/host/nativeProjectId", TOKEN_PATTERN, value.host.nativeProjectId);
    checkRelativePath(issues, "/host/root", value.host.root);
  }
  if (checkMap(issues, "/roles", value.roles)) {
    for (const [key, role] of Object.entries(value.roles)) {
      if (!ROLE_KEY_PATTERN.test(key)) {
        issues.add(`/roles/${key}`, "role key must be APP or APP/ROLE with slug parts");
      } else if (RESERVED_ROLES.includes(key)) {
        issues.add(`/roles/${key}`, "is reserved for Coordination Kit");
      }
      checkRole(issues, `/roles/${key}`, role);
    }
  }
  if (checkMap(issues, "/operations", value.operations)) {
    for (const [app, operation] of Object.entries(value.operations)) {
      const at = `/operations/${app}`;
      const problem = slugProblem(app);
      if (problem !== null) {
        issues.add(at, `app ID ${problem}`);
      }
      checkOperation(issues, at, operation);
    }
  }
  if (checkArray(issues, "/transfers", {}, value.transfers)) {
    value.transfers.forEach((transfer, index) =>
      checkTransfer(issues, `/transfers/${index}`, transfer),
    );
  }
  return issues.list.length === 0;
}

/** Check roles, apps and role references against the workspace configuration. */
function checkAgainstConfig(issues: Issues, config: WorkspaceConfig, registry: Registry): void {
  const keys = new Set(roleKeys(config));
  for (const key of Object.keys(registry.roles)) {
    if (!keys.has(key)) {
      issues.add(`/roles/${key}`, "is not a configured workspace role");
    }
  }
  for (const [app, operation] of Object.entries(registry.operations)) {
    if (!Object.hasOwn(config.apps, app)) {
      issues.add(`/operations/${app}`, "is not a configured workspace app");
    }
    if (!Object.hasOwn(registry.roles, operation.busOwner)) {
      issues.add(`/operations/${app}/busOwner`, "is not a registered role");
    }
  }
  registry.transfers.forEach((transfer, index) =>
    transfer.roles.forEach((role, roleIndex) => {
      if (!keys.has(role)) {
        issues.add(`/transfers/${index}/roles/${roleIndex}`, "is not a configured workspace role");
      }
    }),
  );
}

/**
 * Validate a version 1 registry and check its keys against `config` when supplied. The result has
 * no role `worktree`, which an older registry may still carry.
 */
export function validateRegistry(config: WorkspaceConfig | undefined, value: unknown): Registry {
  const issues = new Issues();
  if (checkStructure(issues, value) && config !== undefined) {
    checkAgainstConfig(issues, config, value);
  }
  issues.throwIfAny("registry.json");
  return withoutWorktrees(value as Registry);
}

export const RegistrySchema = { validate: validateRegistry, version: 1 } as const;
