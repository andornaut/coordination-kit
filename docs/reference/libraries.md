# Libraries

## Public build APIs

The library APIs are Node build and operations tools, not APIs for a running game. Import their
explicit subpaths:

| Subpath                                      | Purpose                                                                           | Main symbols                                                                                                                                                        |
| -------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@andornaut/coordination-kit/build/registry` | Configuration, addresses and the registry with its guarded writes.                | `loadLayout`, `appLayout`, `resolveTargets`, `roleKeys`, `readRegistry`, `createRegistry`, `updateRegistry`, `resolveRole`, `resolveConversation`, `resolveHarness` |
| `@andornaut/coordination-kit/build/store`    | The coordination store and its message lifecycle ([guide](store.md#library-api)). | `Store`, `storePath`, `storeSend`, `storeInbox`, `wakeRecipient`, `identifyCaller`, `identifySession`, `OPERATOR_ACTOR`, `PROJECTIONS`, `StoreError`                |
| `@andornaut/coordination-kit/build/shared`   | The utilities the kits share.                                                     | Durable writes and JSON reads, `flock(1)` locks, the layout, validation, exit codes, help synopses, identifiers and the persisted JSON form                         |

There is no root barrel, wildcard export, public runtime API or public test API. Fixtures,
harnesses and private modules are not exported. The `./package.json` export is package metadata.
The CLI remains the operator entry point.

The bundles share their common modules through `dist/chunks/`, so a consumer that imports several
subpaths gets one instance of each module: an error class thrown by one subpath is the same class
another subpath exports. Each bundle imports only `node:` builtins and those chunks.

## Shared utilities

Selected exports of `@andornaut/coordination-kit/build/shared`:

- `Clock`, the injected time source: a function returning a `Date`.
- The Codex control endpoint: `resolveCodexControlSocket`, `CodexControlSocketEndpoint` and
  `CodexControlSocketOptions`. Startup tools can select the path without probing the socket. See
  [Codex control socket](registry.md#codex-control-socket).
- Durable files: `writeDurable`, `writeJsonDurable`, `fsyncDirectory`, `readJson`,
  `readJsonIfExists` and `JsonFileError`.
- Locks: `holdLock`, `holdLockAsync`, `withLock`, `lockIsFree`, `LockBusy`, `LockError` and
  `LockMissing`.
- The layout: `loadLayout`, `appLayout`, `projectApp`, `validateConfig`, `roleKeys`,
  `appRoleKeys`, `appOfRole`, `UnknownApp`, `CONFIG_FILE_NAME`, `STATE_DIR_NAME`, `Layout`,
  `AppLayout` and `WorkspaceConfig`.
- Validation: `Issues`, `ValidationError`, the `check*` helpers and the UUID, conversation ID and
  secret-key patterns.
- The command contract: `EXIT_OK`, `EXIT_INVALID`, `EXIT_USAGE`, `EXIT_REFUSED`, `Io` and
  `Handler`, and the help synopsis helpers `formSynopsis`, `usageText` and `CommandSpec`.
- Identifiers: `isCanonicalUuid`, `canonicalUuid`, `CANONICAL_UUID`, `SHA_PATTERN`, `uuid5`,
  `NAMESPACE_URL` and `NAMESPACE_DNS`.
- The Python-compatible JSON form of persisted state: `dumpsJson`, `pyJsonDumps`, `isRecord`,
  `digest`, `sameJson` and `PyJson`.

## Workspace wake control

`@andornaut/coordination-kit/build/shared` exports `workspaceWakePaused(layout)` and
`setWorkspaceWakePaused(layout, paused)`, the functions behind `wake status`, `wake pause` and
`wake resume`. Pass a layout from `loadLayout(root)`. The read returns a boolean and treats an
unreadable marker as paused. The asynchronous setter serializes both transitions with in-flight
automatic wakes. Repeating a transition keeps the existing state. Workspace Kit decides when to
pause. See [workspace wake pause](store.md#workspace-wake-pause).

## Registry library

`@andornaut/coordination-kit/build/registry` is the typed configuration and registry module. It
uses only `node:` builtins and `flock(1)`; `dist/cli.js` embeds the same source. Context
parameters come first and the subject last.

- `loadLayout(root)` validates `coordination-kit.json` and resolves the state paths.
  `appLayout(layout, appId)` gives an app's ID, display name and directory (`repo`), throwing
  `UnknownApp` for an unconfigured app. `projectApp(layout)` returns the app of a root with one
  app at `.` (or a path such as `./` that normalizes to it), else null. `validateConfig(value)` validates a configuration with each app's roles
  as role keys.
- Configured roles: `roleKeys(config)`, `appRoleKeys(config, appId)` and
  `appOfRole(config, role)`.
- Addresses: `parseAddress(value)` parses `APP` or `APP/ROLE`. `resolveTargets(apps, address)`
  returns the role keys an address targets (every role of the app for `APP`),
  `resolveTargetList(apps, addresses)` the distinct keys of several,
  `resolveRecipient(apps, address, {defaultRole})` the one recipient of `msg send --to` and
  `join` (`APP` of an app with several roles only with `defaultRole`), and
  `resolveSingleRole(apps, address)` the one role an `APP/ROLE`, or a single-role `APP`, names.
  Each throws `AddressError` with the bad value. Its `kind` is `malformed` for a value
  that is not an address (a usage error), `unknown` for one that names no configured role, and
  `ambiguous` for a recipient `APP` of an app with several roles (both refusals);
  `isMalformedAddress(error)` tells a usage error apart. `SLUG_PATTERN`, `OPERATOR`, `WATCHDOG`
  and `RESERVED_ROLES` name the slug rule and the reserved identities.
- `readRegistry(layout)` returns a validated snapshot carrying its `revision`, throwing
  `RegistryMissing` when absent, `RegistryRoleUnconfigured`, with the `key`, for a role key the
  configuration no longer declares, and a `ValidationError` when the file does not parse or
  validate. `RegistrySchema`, `validateRegistry`, `HARNESSES` and
  `TRANSFER_PHASES` come with the record types.

### Resolve a role

All three lookups throw `UnknownRole` for an unregistered key.

| Call                                  | Result                                                       |
| ------------------------------------- | ------------------------------------------------------------ |
| `resolveRole(registry, role)`         | The registered role key.                                     |
| `resolveHarness(registry, role)`      | The role's override or the registry default.                 |
| `resolveConversation(registry, role)` | The effective harness's conversation ID, or null if unbound. |

### Write the registry

Writes acquire `layout.registryLock` with a 30-second default timeout. Pass the lock handle in
`options.held` if you already hold it. Each write sets `updatedAt` from `clock` and validates the
result before writing durably. A `ValidationError` leaves the file unchanged.

- `createRegistry(clock, layout, initial, options?)` starts at revision 1 and throws
  `RegistryExists` if the file exists.
- `updateRegistry(clock, layout, expectedRevision, mutate, options?)` throws `RevisionConflict` on
  a revision mismatch. Otherwise it applies `mutate` to a private copy and increments the
  revision.
- `switchHarness(clock, layout, registry, roles, harness)` makes `harness` effective for the
  listed roles under the snapshot's revision, writing nothing when every role is already on it.
  `applyHarness(draft, roles, harness)` is the same change inside an `updateRegistry` mutation.
  Neither changes conversation IDs or any other field.
