# Libraries

## Public build APIs

All library APIs are Node build and operations tools, not APIs for a running game. Import their
explicit subpaths:

| Subpath                                      | Purpose                                                                                      | Main symbols                                                                                                                                                                                                 |
| -------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@andornaut/coordination-kit/build/registry` | Registry configuration, routing and guarded updates.                                         | `loadLayout`, `appLayout`, `gameLayout`, `roleKeys`, `readRegistry`, `createRegistry`, `updateRegistry`, `resolveRole`, `resolveConversation`, `resolveHarness`, `selectHarness`, `RegistrySchema`           |
| `@andornaut/coordination-kit/build/review`   | The scheduled review seam and the review route ([guide](review.md#scheduled-review-seam)).   | `deliverReview`, `storeReview`, `composeBrief`, `showBrief`, `coordinationEmit`, `REASON_TOKENS`, `readRoleRoute`, `routeRecipient`, `validateRoleRoute`, `RouteError`                                       |
| `@andornaut/coordination-kit/build/store`    | The filesystem coordination store and its message lifecycle ([guide](store.md#library-api)). | `Store`, `storePath`, `sendMessage`, `readInbox`, `closeMessage`, `retainMessage`, `wakeRecipient`, `rearmWake`, `resolveCaller`, `storeRetire`, `closeRequest`, `readRequests`, `PROJECTIONS`, `StoreError` |
| `@andornaut/coordination-kit/build/shared`   | The utilities both kits run on.                                                              | Durable writes and JSON reads, `flock(1)` locks, the layout, validation, app reporting configuration, exit codes, help synopses, identifiers and the persisted JSON form                                     |

There is no root barrel, wildcard export, public runtime API or public test API. Fixtures,
harnesses and private modules are not exported. The `./package.json` export is package metadata.
The CLI remains the operator entry point.

The API bundles share their common modules through `dist/chunks/`, so a consumer that imports
several subpaths gets one instance of each module: an error class thrown by one subpath is the
same class another subpath exports. Each bundle imports only `node:` builtins and those chunks.

## Shared utilities

Selected exports from `@andornaut/coordination-kit/build/shared` include the following.

- `Clock` is the injected time source, a function returning a `Date`.
- Codex control endpoint: `resolveCodexControlSocket`, `CodexControlSocketEndpoint` and
  `CodexControlSocketOptions`. Startup tools can use this path selector without probing the
  socket. See [Codex endpoint selection](registry.md#scoped-harness-doctor).
- durable files: `writeDurable`, `writeJsonDurable`, `fsyncDirectory`, `readJson`,
  `readJsonIfExists`, `JsonFileError`;
- locks: `holdLock`, `holdLockAsync`, `withLock`, `lockIsFree`, `LockBusy`, `LockError`,
  `LockMissing`;
- layout: `loadLayout`, `gameLayout`, `roleKeys`, `UnknownGame`, `CONFIG_FILE`,
  `PROJECT_CONFIG_FILE`, `Layout`, `GameLayout`;
- validation: `Issues`, `ValidationError`, the `check*` helpers and the ID, UUID and secret-key
  patterns;
- app reporting configuration: `loadReportsConfig`, `validateReportsConfig`, `addressedRoles`,
  `gameRecipients` and `ReportsConfig`. `appReportRoles` returns an app's `ReportRoles` from its
  [event source](configuration.md#event-source) or, without one, its `delivery-kit.json` reports.
  `checkEventSource` validates an event source and `EventSource` is its type;
- the command contract: `EXIT_OK`, `EXIT_INVALID`, `EXIT_USAGE`, `EXIT_REFUSED`, `Io`, `Handler`,
  `coordinatorRoot`, and the help synopsis helpers `formSynopsis`, `usageText`, `CommandSpec`;
- identifiers: `isCanonicalUuid`, `CANONICAL_UUID`, `SHA_PATTERN`, `uuid5`, `slotRequestId`,
  `eventRequestId`;
- the Python-compatible JSON form of persisted state: `dumpsJson`, `pyJsonDumps`, `isRecord`,
  `digest`, `PyJson`.

## Workspace wake control

`@andornaut/coordination-kit/build/shared` exports
`workspaceWakePaused(layout)` and `setWorkspaceWakePaused(layout, paused)`.
Pass a layout from `loadLayout(root)`. The read returns a boolean and treats
an unreadable marker as paused. The asynchronous setter serializes both
transitions with the automatic wake lease. Repeating the same transition
preserves the existing state. Workspace Kit owns when to call it.

## Registry library

`@andornaut/coordination-kit/build/registry` is the typed registry module the skills use. It uses
only `node:` builtins and `flock(1)`; `dist/cli.js` embeds the same source. Context parameters
come first and the subject last.

- `loadLayout(workspaceRoot)` and `appLayout(layout, appId)` resolve configuration, checkout
  and state paths. `appRoleKeys(config, appId)` returns the app's exact configured role keys.
  `validateWorkspaceConfig(value)` reads either workspace shape. `gameLayout(layout, game)`,
  `roleKeys(config)` and `validateGameCoordinatorConfig(value)` remain compatible with
  `GameCoordinatorConfig`. `GameDevConfig` and `validateGameDevConfig` remain identical aliases
  for readers that still use those names.
- `readRegistry(layout)`: a validated snapshot carrying its `revision`; `RegistryMissing` when
  absent.
- `RegistrySchema`, `validateRegistry`, `HARNESSES` and `TRANSFER_PHASES`, with the record types.

### Resolve a role

All three lookups throw `UnknownRole` for an unregistered key.

| Call                                  | Result                                                       |
| ------------------------------------- | ------------------------------------------------------------ |
| `resolveRole(registry, role)`         | The registered role key.                                     |
| `resolveHarness(registry, role)`      | The role's override or the registry default.                 |
| `resolveConversation(registry, role)` | The selected harness's conversation ID or `null` if unbound. |

### Write the registry

Writes acquire `layout.registryLock` with a 30-second default timeout. Pass the lock handle in
`options.held` if you already hold it. Each write sets `updatedAt` from `clock` and validates the
result before writing durably. A `ValidationError` leaves the file unchanged.

- `createRegistry(clock, layout, initial, options?)` starts at revision 1 and throws
  `RegistryExists` if the file already exists.
- `updateRegistry(clock, layout, expectedRevision, mutate, options?)` throws `RevisionConflict`
  on a revision mismatch. Otherwise it applies `mutate` to a private copy and increments the revision.
- `selectHarness(clock, layout, expectedRevision, {harness, apps?, roles?}, options?)` uses
  `updateRegistry`. Select at least one app or role. Every selected role must have a conversation
  on the target harness before any override changes. Use `"default"` to remove the selected overrides.
