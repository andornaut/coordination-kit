// @andornaut/coordination-kit/build/registry: the typed public registry module.
export {
  AddressError,
  isMalformedAddress,
  OPERATOR,
  parseAddress,
  RESERVED_ROLES,
  resolveRecipient,
  resolveSingleRole,
  resolveTargetList,
  resolveTargets,
  SLUG_PATTERN,
  WATCHDOG,
} from "../core/address.ts";
export {
  type AppEntry,
  type AppLayout,
  appLayout,
  appOfRole,
  appRoleKeys,
  type Layout,
  loadLayout,
  projectApp,
  roleKeys,
  UnknownApp,
  validateConfig,
  type WorkspaceConfig,
} from "../core/configuration/layout.ts";
export { LockBusy, LockError } from "../core/files/lock.ts";
export { ValidationError } from "../core/validate.ts";
export { resolveConversation, resolveHarness, resolveRole, UnknownRole } from "./resolve.ts";
export {
  type Activation,
  type Actor,
  type Adoption,
  type Harness,
  HARNESSES,
  type Mutable,
  type Operation,
  type Registry,
  type RegistryDraft,
  RegistrySchema,
  type RoleRecord,
  type Transfer,
  TRANSFER_PHASES,
  type TransferPhase,
  validateRegistry,
} from "./schema.ts";
export { applyHarness, switchHarness } from "./selection.ts";
export {
  createRegistry,
  readRegistry,
  RegistryExists,
  RegistryMissing,
  RegistryRoleUnconfigured,
  RevisionConflict,
  type UpdateOptions,
  updateRegistry,
} from "./store.ts";
