# Registry

`registry.json` (schema 1) records each role's ownership and conversation ID per harness.
It lives in the [workspace state directory](configuration.md#state), normally
`.coordination-kit/`. The `transfers` field carries the hold, acceptance and activation markers.

| Field                             | Content                                                                                                                                                                                            |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`, `revision`, `updatedAt` | `1`, a non-negative integer incremented on every write, and a UTC timestamp.                                                                                                                       |
| `harness`                         | `claude` or `codex`: the default harness for roles without an override.                                                                                                                            |
| `host`                            | `nativeProjectId` and `root` (relative to the workspace).                                                                                                                                          |
| `roles.<key>`                     | `ownership`, `worktree` (relative to the workspace), `conversations` (`claude` and `codex`, each an ID or null), and optional `harness`, `branch`, `phase`, `activation` (`marker`, `checkpoint`). |
| `operations.<id>`                 | `busOwner` (a role key), optional `activation.marker` and `lastAdoption` (`at`, `version`, `cliSha256`, optional `integrity` and `evidenceRef: "protocol-artifact:<audit hash>"`).                 |
| `transfers[]`                     | `marker`, `from`, `to`, `phase` (`source-held`, `accepted` or `active-confirmed`), `roles` and `checkpoint`.                                                                                       |

- Every role key must be a configured role, and every `operations` key a configured app or legacy game ID.
- Role references (`busOwner`, `reports.recipient`, `reports.workerParents`, `--requester`,
  `--role`, `--recipient`, `--parent`) use registered role keys; explicit inbox conversation UUID
  selectors follow the [inbox validation rules](commands.md#command-semantics). There are no role aliases.
- Every writer holds the sibling `registry.lock`, rejects a changed `revision`, validates the result,
  writes durably and increments `revision`.
- The skills own every field except `operations.*.lastAdoption`, which is reserved for
  supported resident-adoption recording. The harness-selection CLI changes only selected roles' `harness` overrides and
  registry revision metadata; it preserves all other fields, including `operations`.
- `session start` writes one field: after a proved Claude `/clear`, it replaces the cleared
  role's `conversations.claude` with the new ID under the revision it read, refusing
  `rotation-conflict` when the revision changed. See [rebind after /clear](store.md#rebind-after-clear).

## Create and extend a registry

The [registry library](libraries.md#registry-library) provides `createRegistry` for a new
`registry.json` and `updateRegistry` for revision-checked changes to an existing registry.
Creation sets revision 1 and refuses an existing file. Supply the actual coordinator project and
native conversation IDs from the workspace owner. A null conversation marks an unbound harness.

For a new game, first add its role keys to [the coordinator configuration](configuration.md#add-a-game).
The coordinator then adds those roles and their worktree paths to the registry using the current
revision. The CLI's `harness select` only changes existing role overrides.
For a new app workspace, see [Getting started](../guides/getting-started.md#set-up-an-app-workspace).
Standalone projects use their own [registration command](../guides/standalone.md#install-and-initialize).

## Scoped harness selection

`roles.<role>.harness`, when present, is `claude` or `codex`. An absent override falls back to the
top-level `harness`, preserving the global-only schema 1 behaviour. Selection records an adapter
choice, not activation, target startup, ownership acceptance, delivery control or permission to
clear a hold or question. Changing selection requires the caller's explicit authority for that
exact scope.
This operator command uses the current registry and its expected revision.

Older schema 1 readers reject the new role field. Upgrade every reader of the shared registry
through a reviewed consumer pin before writing any override. A successful readiness probe does
not authorize adoption or mutation.

After explicit approval and the reader upgrades, probe the selected target and apply one atomic,
revision-checked selection, using the freshly read registry revision for `N`:

```sh
coordination-kit claude ready \
  --app archies-dog-walks \
  --app chibis-way-home
coordination-kit harness select \
  --harness claude \
  --expected-revision N \
  --app archies-dog-walks \
  --app chibis-way-home
```

Each `--app` selects every configured role for that app. Repeat `--role` to add registered
roles to the selection. Missing or invalid roles, an unknown app, an unavailable selected
conversation ID or a changed revision refuse the entire mutation. At least one scope is
required. `--harness default` removes the selected overrides. Unselected apps, shared roles,
conversation IDs, worktrees,
activation markers, operations, delivery state and schedules remain unchanged. No provider is
started and no runner is restarted by selection.

## Recover a restored identity

Use the [pinned mapping plan](commands.md#prepare-and-check-a-role-mapping-plan)
to check a consumer against a detached workspace. The store API exposes an
immutable schema 1 lookup snapshot. Use absolute canonical paths and independently
approved pins.

```ts
import { recoverRoleIdentity } from "@andornaut/coordination-kit/build/store";

const identity = recoverRoleIdentity({
  schema: 1,
  consumer: "restored-audit",
  directory,
  evidence,
  evidenceSha256,
  planDirectory,
  mappingSha256,
  storedRole: "game-coordinator",
  publicRole: "app-coordinator",
  // Only for schema 2 review routes
  reports: { file: reportsFile, expected: reportsSha256 },
});

identity.storedRole("app-coordinator"); // game-coordinator
identity.publicName("game-coordinator"); // app-coordinator
identity.select({ roles: ["app-coordinator"] }); // ["game-coordinator"]
```

Recovery validates the registry, checks both replays and compares the complete
plan against its pin and expected bytes. It throws on mismatch. The snapshot
exposes `mappingSha256`, `registryRevision` and `canApply: false`. Recover again
after restart or changed inputs. No mapping is installed in the registry.

- `storedRole` accepts public names only. The previous name is retired at this
  boundary. `publicName` accepts registered stored keys only. Other registered
  roles keep their names.
- `select` converts explicit public roles before the existing harness scope check.
  App expansion uses configured stored keys and returns sorted unique stored keys.
- `caller(env)` matches supplied native IDs against the snapshot's effective
  harness bindings. It returns only `{ storedRole, publicName }` and refuses
  ambiguous or unbound callers. It confers no permissions or worker proof.

Existing registry exports, selectors, durable event keys and live commands keep
schema 1 semantics. The recovered snapshot is for consumer qualification only.

For a plan containing a [transfer supersession](commands.md#qualify-a-stale-accepted-transfer),
also supply `supersession: { file: approvalFile, expected: approvalSha256 }` to
`recoverRoleIdentity`. Recovery checks the original entry, current authorities
and independent approval again. A registry-only reader still sees the accepted
entry and every subsequent transfer unchanged.

## Control a role cutover

`@andornaut/coordination-kit/build/store` exports `runRoleCutoverV1`,
`RoleCutoverProviderV1`, `RoleCutoverRequestV1`, `RoleCutoverOperationV1`
and `RoleCutoverResultV1`. Use a trusted owner process. There is no CLI switch,
automatic adoption, default provider or CK service to maintain external exclusion.
**Selection changes the primary registry and fences the old journal.** Ordinary
clients cannot open the successor. Keep all unqualified paths stopped.

### Owner prerequisites

1. Obtain independent authority for the migration and any historical transfer
   disposition. Retain the original accepted record and unresolved history.
2. Establish durable exclusion of new work across all affected processes.
   Drain in-flight CK writers, sessions, review, outbox, runner and native queue
   effects. The admission hold must survive process death and prevent stale
   clients from restarting. Require the native custodian to account for every
   queued or in-flight effect. Unknown ownership or a lost hold blocks the call.
3. Qualify the exact consumer builds and routes. Authenticate current owner
   evidence, including runner and native custody. Pin that evidence separately.
   An inventory, response count, free lock or receipt cannot establish control.
4. While drained, take an independent restore and prepare an exact
   [mapping plan](commands.md#prepare-and-check-a-role-mapping-plan).
   Keep the full `RoleIdentityRecovery` object as `plan`, including reports and
   the applicable `carryForward` or `supersession` pin. Any change before
   selection requires new evidence. Use the original plan for forward recovery.

### Shared admission before selection

The owner must first disable entry paths that can bypass admission and
verify their drain. Include direct CLI and library access, old binaries,
launchers, scheduled starts, children, queued submissions and native effects.
A stopped runner can restart. Bare CK commands do not consult this directory.
Keep each path disabled until its replacement is qualified. Unknown coverage
blocks migration.

Provision one dedicated, durable, canonical absolute directory outside both
checkouts. Require the same path, filesystem identity and working cross-process
flock for every participant. Limit writes to the trusted controller. Provision
empty single-link regular files `control.lock` and `admission.lock` once.
Never replace, touch or truncate them. Set `lockFile` to the absolute path of
`control.lock`. Give participants read access to all control files.

Before first use, with all paths stopped, the controller creates the following
`admission.json` once using `writeJsonDurable` with exclusive creation.
Use a fresh canonical UUID for `openEpoch` and the exact qualified build
digests for all three consumers. Distribute its raw SHA-256 as `openSha256`
and the epoch independently. Preserve the exact open file bytes for a future
[successor deployment](#open-a-qualified-successor). Bind the actual installed artifact at launch.
Never adopt pins by reading the current record on restart.

```ts
import {
  closeRoleAdmissionV1,
  roleAdmissionLockIdV1,
  withRoleAdmissionV1,
} from "@andornaut/coordination-kit/build/shared";

const openRecord = {
  schema: 1,
  phase: "open",
  epoch: openEpoch,
  lockId: roleAdmissionLockIdV1(directory),
  consumers: { appCoordinator, coordinationKit, deliveryKit },
};
await withRoleAdmissionV1(
  { directory, epoch: openEpoch, openSha256, consumer, buildSha256 },
  async () => runThroughFinalReceipt(),
);
```

Each CK, DK and coordinator invocation uses its own consumer key and verified
build digest. Acquire admission before component locks, reads, claims or
effects. Keep it through completion, reconciliation and final receipts. Gate
launcher and child independently. A child cannot rely on an inherited lock.
Record outstanding effects durably before submission so custody survives a
crash. Refuse on any error. Never retry outside the gate.

With separate authority to stop admission, choose the cutover UUID `epoch`
once and preserve it before invoking the controller.

```ts
const { admissionSha256 } = closeRoleAdmissionV1({ directory, epoch, openSha256 });
```

The controller takes `control.lock`, durably retires the open digest in
`closed-<openSha256>.json`, writes `closing` and tries exclusive
`admission.lock`. A busy controller proves nothing. Busy admission leaves
new work blocked while existing shared holders finish. Retry with the same
pins after contention or interruption. Only success confirms `held` and
returns the held file digest. Preserve both records across restarts.
This establishes exclusion for participating paths only. Independently
reconcile native and external effects that could outlive a holder.

Selection, recovery and selected reads take controller then exclusive admission
before CK locks. Both locks release between calls. Durable closure remains in
force through route publication and recovery. The predecessor stays retired.
Do not restore an open file or remove a stop record. A successor deployment
requires separate authority and qualified routes.

### Rebind a primary checkout before selection

The owner-only `runCheckoutRebindV1` export in
`@andornaut/coordination-kit/build/store` qualifies a single same-filesystem
rename under **held** admission. Use the owner entry from a stationary
checkout or installed package. CK never moves the checkout, changes a route,
launches a service or opens admission here. Existing authority and source-fence
bytes remain the origin proof, including the historical root. The authority
digest for [selection](#exact-owner-inputs) stays unchanged.

After activation, the runtime accepts an empty directory or a directory
containing only a real `.codex-attachments` directory at the retired path.
Other entries at the retired path refuse access with `rebind-binding`.

Require the schema-1 workspace registry, primary Git checkout with a commit
and no linked worktrees, active file authority, existing registry and active
journal writer locks, and a schema-2 work-protocol pointer to an existing
external directory. The origin's `legacyPath` must be exactly
`<stateRoot>/coordination.db`. Both roots must be absolute, canonical and
disjoint. Only one can exist. The admission directory, external state and
approval file must remain outside both roots.

1. Stop all writers and drain native and external effects. Close admission
   as above and keep independent continuous exclusion through preparation,
   rename, recovery and selection. Cover older binaries, raw filesystem and
   `Store.open` users, launchers and runners. The per-call locks cannot prove
   exclusion between calls. A gap or an unknown blocks continuation.
2. Independently qualify the checkout-local inventory, including unchanged
   bus bytes and pending effects. Local relative addresses move with the
   checkout, including `var/games/<app>/bus` when configured. Sibling app and
   kit repositories and worktrees must retain their absolute addresses.
   CK checks directory identity, role worktrees, host root, bus and handoff
   directories and both activation and transfer checkpoint references.
   Missing paths retain the same missing suffix under the same existing
   ancestor. A missing checkpoint leaf may have a single directory symlink
   as its immediate parent. CK pins the checkout-relative alias, exact relative
   link text, canonical in-checkout destination, link and directory identities
   and missing filename. The link parent must be canonical. Absolute, external
   and chained aliases are refused. CK does not inspect bus or checkpoint payloads.
3. Supply the following exact approval JSON at a stationary regular file.
   Pin its raw SHA-256 independently in `approval.expected`. Use the same
   canonical JSON digests and journal evidence as the restored mapping.
   `authoritySha256` and `sourceFenceSha256` additionally hash the original
   file bytes, including whitespace. `gitHead` is the checked-out Git commit.
   `selection` is the active checkpoint selection or null, and an absent
   route uses the canonical digest of null. `evidenceSha256` pins the
   independent drain and inventory proof.

```ts
const held = { epoch, admissionSha256, consumers };
const paths = { from, to, directory, stateRoot };
const approved = {
  schema: 1,
  action: "approve-checkout-rebind",
  decision,
  ...paths,
  ...held,
  evidenceSha256,
  gitHead,
  authorityDigest,
  authoritySha256,
  sourceFenceSha256,
  head,
  selection,
  registryRevision,
  registryDigest,
  configDigest,
  routeDigest,
};
```

Use the original held epoch, admission file digest and exact three consumer
builds. The trusted provider's `current()` must independently verify this
witness on every call, including after restart. Never infer it from a file.

```ts
const witness = {
  schema: 1,
  ...held,
  approvalSha256: approval.expected,
  writers: "excluded",
  externalEffects: "drained",
  nativeCustody: "drained",
  inFlight: 0,
  unknowns: [],
};
```

Use `CheckoutRebindProviderV1`, `CheckoutRebindRequestV1` and
`CheckoutRebindOperationV1` from the store export. Retain the exact returned
pin outside the checkout. Each result includes `schema: 1`, `phase`, current
`root`, `preparedSha256`, `authorityDigest`, `head`, `registryRevision` and
the held fields.

```ts
import { runCheckoutRebindV1 } from "@andornaut/coordination-kit/build/store";

const request = { schema: 1 as const, ...paths, approval };
const { preparedSha256 } = await runCheckoutRebindV1(provider, request, { kind: "prepare" });
const verify = () => runCheckoutRebindV1(provider, request, { kind: "verify", preparedSha256 });
await verify();
// Separate owner action under continuous exclusion. Rename once and recheck the inventory.
await verify();
await runCheckoutRebindV1(provider, request, { kind: "activate", preparedSha256 });
await verify();
```

Preparation publishes `<stateRoot>/checkout-rebind-<authority-id>.json`.
Keep it permanently after activation. The pending intent blocks ordinary
managed store and registry writes. Verify is read-only. At the destination,
activation syncs the rename parents and publishes `checkout-rebind.json` in
the checkout's ignored runtime directory. This is the forward-only boundary.
After verifying `active`, use the destination as the role cutover request
root with the same independently qualified selection pins. Any intervening
append or revision change requires fresh role evidence.

For a lost reply, keep the exclusion and retry only the identical operation
and evidence. Retry prepare at the source. At the destination, verify or
retry activation before further writes. After activation, never reverse the
move, even before the first append. After journal advancement use normal
authority checks and fresh evidence. Do not retry the stale head.

Only before activation, with the original exclusion uninterrupted, the
owner can rename the same directory back, verify `prepared` at the source,
then call `runCheckoutRebindV1(provider, request, { kind: "cancel", preparedSha256 })`.
Cancellation retains the intent under a `.cancelled` name keyed by authority
and canonical approval digest. It refuses reuse of the cancelled approval.
Admission remains held. A stopped predecessor cannot be reopened by this
operation. A lost cancellation reply permits only the same cancellation retry.
Never delete an intent, witness or stop file to resolve a refusal.

### Exact owner inputs

Use absolute canonical paths. Keep the same three build digests and the
cutover UUID returned by closure. Do not prelock either control file.

Use the following exact JSON shapes. Each digest is lowercase SHA-256.
Use the approved restore's checkpoint `selection`, journal `head`, authority,
registry digest and source revision N. Supply the verified mapping digest,
the cutover UUID `epoch`, and independent pins for the three builds.
`evidenceSha256` pins the owner's complete authenticated drain evidence.

```ts
const consumers = { appCoordinator, coordinationKit, deliveryKit };
const binding = {
  authorityDigest,
  registryDigest,
  registryRevision,
  mappingSha256,
  consumers,
};
const drainRecord = {
  schema: 1,
  action: "hold-role-cutover",
  ...binding,
  epoch,
  lockFile,
  head,
  admission: "held",
  admissionSha256,
  inFlight: 0,
  nativeCustody: "drained",
  externalEffects: "drained",
  evidenceSha256,
  unknowns: [],
};
```

Publish the drain record outside both checkouts. Obtain separate cutover
approval for its exact file digest `drainSha256`. The `decision` must be a
distinct approved `q-...` decision. Publish the approval outside both checkouts.

```ts
const approvalRecord = {
  schema: 1,
  action: "approve-role-cutover",
  ...binding,
  id: epoch,
  decision,
  head,
  selection,
  storedRole,
  publicRole,
  drainSha256,
};
```

The owner supplies a synchronous `provider.current()`. At every call it must
independently verify the continuing admission hold, decisions, original
evidence and consumer pins. Throw on loss of custody or return the actual
unknowns. CK checks an exact witness with these fields.

```ts
const witness = {
  schema: 1,
  epoch,
  phase,
  approvalSha256,
  drainSha256,
  mappingSha256,
  authorityDigest,
  registryDigest,
  registryRevision,
  consumers,
  unknowns: [],
};
```

Keep the original registry digest in both phases. Use `phase: "drained"` at N
through selection and lost-reply recovery. After confirmed selection use
`phase: "selected"` at N+1. Neither phase permits releasing the owner hold.
A provider that echoes request data violates this contract. CK cannot observe
or authenticate external controls. The callback can run under CK locks and
must not acquire them or call CK recursively.

### Calling and recovering

```ts
import {
  runRoleCutoverV1,
  type RoleCutoverRequestV1,
} from "@andornaut/coordination-kit/build/store";

const request: RoleCutoverRequestV1 = {
  schema: 1,
  root,
  plan,
  lockFile,
  drain: { file: drainFile, expected: drainSha256 },
  approval: { file: approvalFile, expected: approvalSha256 },
};
const selected = await runRoleCutoverV1(provider, request, { kind: "select" });
```

`root` is the primary checkout. Both `expected` values are independent raw
file digests. Record the returned schema, kind, epoch, admission, approval, drain and
mapping digests, `registryRevision`, `sourceHead` and `selectorSha256` in owner
evidence. Selection returns `phase: "selected"`. Transition the owner witness
to selected only after checking that receipt. Verify before publishing routes.

```ts
const verified = await runRoleCutoverV1(provider, request, { kind: "verify" });
const peek = await runRoleCutoverV1(provider, request, {
  kind: "read",
  argv: ["msg", "inbox", "--peek", "--role", publicRole],
});
```

Verification and reads return the same binding and current replayed `head`.
A read also returns `result` from the ordinary command service. Use canonical
`question list`, `hold list`, `decision list`, `msg inbox --peek` or
`msg status ID` with metadata only. No ambient caller environment is supplied.
No operation returns a writable store, changes a native route, grants a role,
releases an admission hold or starts a runner.

A rejection can follow a durable write. Keep all clients excluded, inspect
the exact original evidence and retry `select` with the same drained epoch
only while continuity remains established. A lost selected reply can be read
back this way. With a confirmed selected witness use `verify` on restart.
On broken continuity, incompatible pins or corruption stop for owner recovery.
Never clear a fence, substitute a new approval or roll back the registry alone.
See [cutover and recovery](../design/registry.md#cutover-and-recovery-boundary).

### Open a qualified successor

This optional owner operation enables only the routes below. Keep every
unsupported entry disabled. Earlier admission clients reject the extended
open record. Qualify all three replacement builds before proceeding. Require
external custody and an independent decision for this exact replacement.
Keep the original open file bytes outside both checkouts before the initial
drain. A digest alone cannot recover the retired deployment epoch.

Use the **select** receipt exactly as returned, including its source head,
selector and held admission digest. Use the original checkpoint `selection`.
The successor must still be at the source head. Supply a new canonical UUID,
distinct from both previous epochs. Use the following exact approval record.

```ts
const replacement = {
  schema: 1,
  action: "open-role-successor",
  decision,
  epoch,
  consumers: { appCoordinator, coordinationKit, deliveryKit },
  evidenceSha256,
  previousOpenSha256: predecessor.expected,
  selected,
  selection,
  unknowns: [],
};
```

Use a separate `q-...` decision from selection and transfer disposition.
The owner authenticates the evidence digest, build digests, permitted routes,
disabled legacy paths and absence of unresolved custody. Keep the approval
outside both checkouts. Pin its raw file bytes independently. The synchronous
`provider.current()` must verify those facts every time and return this shape.

```ts
const witness = {
  schema: 1,
  phase,
  epoch,
  consumers: replacement.consumers,
  replacementSha256: approval.expected,
  selected: selectedWitness,
  unknowns: [],
};
```

Here `selectedWitness` is the original N+1 selected witness with the original
cutover pins. It attests the selected generation. The enclosing witness binds
the new deployment. Use `phase: "opening"` through publication and exact
lost-reply recovery. Preserve continuous exclusion until the owner confirms
the returned receipt and explicitly authorises the qualified paths.

```ts
import {
  openRoleSuccessorV1,
  runRoleSuccessorV1,
  type RoleSuccessorRequestV1,
} from "@andornaut/coordination-kit/build/store";

const input: RoleSuccessorRequestV1 = {
  schema: 1,
  cutover: request,
  predecessor: { file: archivedOpenFile, expected: originalOpenSha256 },
  approval: { file: replacementFile, expected: replacementSha256 },
};
const receipt = openRoleSuccessorV1(provider, input);
```

The result contains `schema: 1`, `approvalSha256`, `epoch` and `openSha256`.
Under both exclusive locks CK persists `replacement-<previousOpenSha256>.json`
and rechecks the generation and custody before atomically publishing the
same record as `admission.json`. The new open format adds `replacement` with
`approvalSha256`, `cutoverEpoch` and `previousOpenSha256`. Preserve the intent,
predecessor stop, selected registry, both journal generations and all evidence.
Retry only the identical approval after interruption. An already open deployment
with later writes must use its existing pins. Closing this deployment is
supported. A further rotation or rollback is unavailable.

After confirmation switch to `phase: "open"`. Distribute the exact pins to
the qualified builds. Use the CK binding and ordinary command arguments
without a root flag. CK supplies the pinned root and, by default, an empty environment.

```ts
const result = await runRoleSuccessorV1(
  provider,
  input,
  {
    directory,
    consumer: "coordinationKit",
    buildSha256: coordinationKit,
    epoch: receipt.epoch,
    openSha256: receipt.openSha256,
  },
  ["msg", "inbox", "--role", publicRole, "--include-body"],
);
```

The owner entry returns `{ code, stdout, stderr }` from the normal dispatcher.
Admission and evidence errors may throw. Treat lost output as ambiguous.
Check status before retrying. The selected command set includes the metadata
readers above, `msg inbox`, `msg retain` and `msg done`,
including existing batch options. Collection records delivery. Use `--peek`
for read-only inspection. Stored IDs remain authoritative in events. Public
names appear in typed outputs.

Call the owner port from the existing trusted invocation. Keep the verified
provider, replacement request and CK admission binding in process. For
role-addressed inbox collection or peek, use the four-argument dispatcher
above. Supply the separate native provider only for operations that need
native custody, such as orientation delivery through the recipient's
existing Codex endpoint.

### Launcher discovery on the admitted successor

Use `readRoleSuccessorRegistryV1` from `@andornaut/coordination-kit/build/store`
for the selected workspace. The schema-2 file is a selector. Reading it as
a normal registry misses the journal's subsequent harness changes.

```ts
import { withRoleAdmissionV1 } from "@andornaut/coordination-kit/build/shared";
import { readRoleSuccessorRegistryV1 } from "@andornaut/coordination-kit/build/store";

await withRoleAdmissionV1(appBinding, async () => {
  const read = (expectedRevision: number | null) =>
    readRoleSuccessorRegistryV1(provider, input, ckBinding, expectedRevision);
  const plan = await read(null);
  const current = await read(plan.revision);
  const role = current.roles[publicName];
  if (!role?.conversation) throw new Error("Unbound launcher target");
  // Use role.storedRole for the existing physical checkpoint.
});
```

Keep the launcher's own admission through the entire operation. Supply the
same open provider, request and inner Coordination Kit binding as
`runRoleSuccessorV1`. Discovery requires no native session. Pass `null` only
to discover the effective revision, then await a pinned read at each fresh
planning and effect boundary. A stale revision rejects with
`successor-registry-revision`. On any refusal stop and re-plan under verified
admission. The detached snapshot grants no launch authority or native custody.

The `RoleSuccessorRegistryV1` result has `schema: 1`, deployment `epoch` and
`openSha256`, `selectorSha256`, replayed `revision`, default `harness`, `host`
(including `root`), `operations` with public `busOwner` names and `roles` keyed
only by public name. Each role retains its optional `harness` override,
`conversations`, `ownership`, `worktree` and any `branch`, `phase` and
`activation`. It adds `effectiveHarness`, selected `conversation` (null if
unbound), `publicName` and `storedRole`. Resolve checkpoints under
`<handoffsDir>/<storedRole>/current.md`. Keep transfer history in the
authoritative store. Never persist this projection as a registry.

### Sessions on the admitted successor

Use the same entry for `session start`, `handoff open|ready|state|show|active`
and `harness select`. Use public role names in scopes. Supply an exact effective
`--native-id` for start, ready and active. This selects a binding. The owner
still verifies actual native custody and acceptance. Worker labels, ambient
identity and automatic Claude `/clear` rebinding are unavailable here.

Follow the [handoff order](#send-time-resolution). An open handoff requires
`sent` and its named target before selection. Activation requires a target
session start after the switch. Activation and cancellation release only the
corresponding handoff holds. This path performs no native wake (`wake: null`
on activation). Cancellation leaves routing unchanged.

The schema-2 selector supplies the initial revision and stays immutable.
Under the registry and journal writer locks, `harness select` checks the
expected revision and appends one schema-1 `registry.harness-selected` event
with the stored roles, harness, new revision, selector and open admission
digests and both registry digests. The event commits the change. Reopening
replays these deltas and checks every pin. A stale view must reopen.
Use the [admitted launcher projection](#launcher-discovery-on-the-admitted-successor),
session output or the last successful selection for the revision.

Existing selectors need no rewrite. Qualify Delivery Kit and App Coordinator
against this replay before the first selection. Older readers can miss the
new routing. Keep them stopped. Other registry edits, transfer markers and
maintenance remain outside this port.

### Selected messages and native custody

The optional fifth argument of `runRoleSuccessorV1` is a
`RoleNativeProviderV1` from `@andornaut/coordination-kit/build/store`.
Supply an owner-qualified provider for this operation. Its synchronous
`current()` must independently verify custody and return exactly these fields.

```ts
const nativeWitness = {
  schema: 1,
  epoch: receipt.epoch,
  openSha256: receipt.openSha256,
  caller: { role: callerRole, harness: callerHarness, conversation: callerId },
  recipient: { role: publicRole, harness: "codex", conversation: recipientId },
  stateRoot,
  custody: "held",
  unknowns: [],
};
```

Use public role names and the exact effective conversations. Set either binding
to `null` when unused. Pin the canonical receipt state root in `stateRoot`
when a recipient is supplied, otherwise use `null`. CK checks the resolved
path against the selected worktrees and this pin throughout the operation.
Keep this witness stable under the owner's continuous
exclusion of competing native routes. CK checks active, unique bindings against
the selected registry and rechecks custody with the generation lease.
A missing, stale or unknown witness cannot authorise native delivery.

For Codex `msg send` the provider also supplies `connect()`, a fresh client for the
qualified recipient's existing Codex control endpoint. CK calls its asynchronous
`call(method, params, deadline?)` and closes it with `close()`. No ambient socket,
replacement frontend or owner-supplied guard override is used. For Claude,
see [selected Claude notifications](#selected-claude-notifications).
Require the recipient's inbox launcher to dispatch through the selected entry
before qualifying delivery.

```ts
const sent = await runRoleSuccessorV1(
  provider,
  input,
  binding,
  ["msg", "send", messageUuid, "--to", publicRole, "--body", body],
  nativeProvider,
);
```

Pin a fresh message UUID before the first send and pass it after `msg send`.
Preserve the exact original for replay. A duplicate never calls the
transport. The original commits before guarded delivery. A pending question or
hold can leave it queued without a wake. Preserve the claim and native receipt
if custody changes. Reconcile unknown outcomes by message and wake ID without
resending. An accepted wake proves no recipient action.

A supplied native caller contributes only its harness conversation variable.
An explicit `--role` selects role-only attribution. An explicit native ID must
match the witness. Selected sends and native attribution do not accept worker
labels. For `msg decide` supply the exact recipient as caller and keep prompt,
reply, scope and body digest evidence distinct. CK records attestations only.
`msg transfer` retains collection, live destination and cross-owner acceptance
checks. Use the existing [message lifecycle](store.md#message-lifecycle).
Work transfers still require the canonical work owner to resolve against
stored repository keys. A native caller never changes registry bindings.

### Selected Claude notifications

Use `serveRoleClaudeChannelV1` from `@andornaut/coordination-kit/build/store`
inside the qualified Claude channel owner. It serves one existing stdio MCP
stream. CK starts no process. The owner must independently prove the stream,
exclusive channel custody and exact session before supplying the native
witness. A diagnostic status file, a registry entry or an asserted launch
argument alone cannot establish that proof.

For the channel, set both native witness bindings to the same
`{ role, harness: "claude", conversation }` using the public role. Add
`claude: { channelId, sessionHash }`. Pin one canonical UUID per logical
channel and the hash of the current direct `session.started` event for that
exact role and conversation. After a harness switch the session must follow
the latest switch for that role. Keep both pins through a same-session reconnect.
For the sender, use its own caller and the same recipient, channel pins,
deployment and state root. No inferred recipient, transcript scan or
`/clear` rebinding is available.

```ts
const code = await serveRoleClaudeChannelV1(provider, input, binding, nativeProvider, {
  input: channelInput,
  write(line) {
    writeCompleteLineSynchronously(line);
    return true;
  },
});
```

The supplied `RoleClaudeStreamV1` writer must throw on an incomplete write.
CK holds shared deployment admission for the connection and one exclusive
channel lock per epoch and conversation. An ordered MCP initialize exchange
enables the ready lock. Use the same `runRoleSuccessorV1` send operation
after readiness. The existing channel poll checks custody even before
initialisation. Ending the stream releases admission. On closure wait for
holders to exit, then retry the exact drain. Refused setup may throw. The
channel returns 0 on clean end and 1 on protocol, custody or output failure.

The channel directory is
`<stateRoot>/wake/claude/<epoch>/<conversation>/<channelId>/`.
Preserve its readiness evidence, schema 1 wake file and per-wake receipts.
CK requires the same outstanding journal claim, accepted completion, wake
sequence, binding and session before emitting the normal payload-free notice
with the public role. A send result of `accepted` confirms wake-file publication.
A `written` receipt confirms synchronous protocol output only. Neither proves
Claude received or handled the message. Restart can emit a pending wake without
an output intent. A `publishing` receipt means unknown output. Stop for owner
reconciliation. Never erase it or replay by guessing.

### Selected worker lineage

A verified Codex parent can call
`inspectRoleWorkerV1(provider, input, binding, nativeProvider, workerNativeId)`
from the store API. Use its exact parent caller with `recipient: null` and
`stateRoot: null`. CK checks the latest surviving successor review, effective
registry revision, delivered result, one-hour slot, unique child and parent
bindings. The result includes public `parentRole`, `storedParentRole`, both
native IDs, review sequence and evidence hash, revision, selector digest and
epoch. An unavailable or superseded proof is refused. This read grants no
worker command access, session transfer or permission to act as the parent.

## Send-time resolution

Route, configuration, briefs and events name roles, never conversation IDs. Each send, wake and
readiness probe reads the current registry. The role's optional `harness` override selects
the adapter, with the registry default as the fallback.
`roles.<role>.conversations.<effective harness>` gives the ID.
Nothing is cached across sends. A missing or null ID is reported `unavailable` for that role,
never as clearance.

A scoped harness handoff selects only its approved roles, with no configuration edit, runner
restart or delivery-state change. The other harness's IDs stay in place. Activation still needs
its separate hold, acceptance and activation checks.

The store's [handoff record](store.md#sessions-and-handoffs) orders it: each role runs
`handoff ready` from its source session, game-coordinator sets `prepared` and `sent`, runs
`harness select` for the scope, then each target session runs `session start` and
`handoff active`, and game-coordinator sets `completed`. The fence admits a target session only
after select, and select fences out the source sessions.

### Decision markers

A Codex role's decision record (`unblock/decisions/<conversation>.json` on its game bus, or the
review host's bus for a shared role) stays keyed by its exact Codex conversation. No wake depends
on it: the [store question guard](store.md#wakes) gates wakes. The scheduled review reads it
read-only to report its structure in `review show` and to pass its resolutions to the native
question collectors. Each resolution has
`question_turn_id`, `question_item_id`, `answer_turn_id` and `answer_item_id`, and each question
turn and item pair appears once. [Stored review diagnostics](review.md#stored-brief) list invalid
field names without exposing their values. The kit does not write it.

## Readiness probe

`claude ready` and `codex ready` send nothing and report whether that adapter can deliver now:

- Claude: `claude agents --json` returns a listing.
- Codex: the endpoint selected by the [shared resolver](#scoped-harness-doctor) accepts a
  connection. An explicit `CODEX_CONTROL_SOCKET` must be a valid absolute socket path.
- The route's recipient and every target, or every game's `reports.recipient` when there is no
  route, have a conversation ID for that harness. An invalid route is never ready.

Output is one JSON line:

```json
{
  "harness": "codex",
  "adapter": { "status": "available", "reason": null },
  "roles": [{ "role": "game-coordinator", "conversation": "<uuid>", "status": "resolved" }],
  "ready": true
}
```

Unscoped `claude ready` and `codex ready` retain this output and probe every route role against
the requested target harness. With `--app` or `--role`, they probe only the selected roles and
add `current_harness` and `probed_harness` to each role row. Unselected games and kits need no
conversation ID for that target. Scopes never create or modify a registry entry.

`harness ready` probes the current effective harness for each selected role. Without a scope it
uses the route recipient and targets, or every game's recipient without a route. Its output contains
`harness: "mixed"`, an `adapters` object keyed by each required harness, the role rows with
`current_harness` and `probed_harness`, and `ready`. Each distinct adapter is probed once. Missing
IDs or unavailable adapter capabilities make the result not ready; an invalid selection fails
closed. These are adapter-and-conversation probes, not proof that questions, queues or ownership
checks are clear.

Readiness exits 0 when ready and 1 when not, including when the registry is missing or the layout
cannot be read. Malformed command options exit 2. It sends nothing and activates nothing.

## Scoped harness doctor

`coordination-kit harness doctor --role ROLE` diagnoses only the role's current effective harness.
Repeat `--role` or `--app ID` to select more roles. At least one nonempty explicit scope is
required; an invalid selection fails before any probe. It sends nothing, performs no queue
writes, starts no frontend and changes no registry, HOLD, activation or draft state.

Output is one JSON line with `schema: 1` and `roles`. Each row includes the exact `role`,
`effective_harness`, `native_id`, `endpoint` path and source, registry `config_reference`,
`channel_reference`, `native_session`, and `layers` for adapter, service, frontend, bridge and channel. Layer
statuses distinguish `available`, `unavailable`, `unknown` and `held`; a registry entry alone
never proves a native HOLD or activation. Inactive bindings are skipped as unknown, and
unselected harnesses are not probed. `failed_layer`, `recovery_owner` and
`supported_next_action` identify an observed failure and its supported diagnostic follow-up.
Recovery actions are reported, never executed. Unknown capabilities remain unknown even when
`failed_layer` is null. Exit 0 means the report has no observed failed layer, not that all
layers are healthy or delivery is safe. Observed failures or invalid configuration exit 1;
malformed options or missing scope exit 2.

Read-only probe eligibility requires `ownership: "active"` and excludes phases `held` and
`source-held`. Other phases, including `prototype-approved`, describe product scope and do not
disable probes. Eligibility never proves native HOLD clearance or activation.

Codex readiness, doctor and wakes use `resolveCodexControlSocket({env, home?, controlSocket?})`:
explicit option, then `CODEX_CONTROL_SOCKET`, then the managed socket under
`.codex/app-server-control/app-server-control.sock` in `home`, else in `env.HOME`. The result is `{path, source}`, where
source is `option`, `environment` or `managed`. Selection performs no probe; an invalid
explicit path never falls back. Doctor uses environment or managed selection and performs only
control connect/initialization and exact `thread/read` with `includeTurns: false` for selected
active bindings. A readable native thread does not prove a healthy TUI, HTTP MCP bridge,
channel, native HOLD clearance or activation. Bridge diagnosis and recovery require the native
owner; doctor never probes authenticated HTTP ports or opens private configuration.

Each Claude row also carries two read-only channel checks; Codex rows carry `null` for both.

- `channel_command` compares the channel MCP server in `claude-channel.mcp.json` in the
  [workspace state directory](configuration.md#state) with the stable command below. It picks
  the first server whose arguments include `claude channel`. The stable command is
  `node <root>/node_modules/@andornaut/coordination-kit/dist/cli.js --root <root> claude channel`.
  Additional arguments are allowed. `status` is `stable` (`stable_path`), `unstable`
  (`command_not_stable_path`, such as an `npx` command, which needs a relaunch to change) or
  `unknown` (`channel_config_missing`, `channel_config_unreadable` or
  `channel_server_not_configured`). It reports the config path, server name, configured command
  and the expected one. A session keeps the command it launched with, so a stable config does not
  prove a running session uses it.
- `channel_server` reports the conversation, version, dist digest, start time, pid and argv from
  the role's [channel status file](review.md#channel-status-file), which a `/clear` rebind does
  not move. `status` is `reported` with `status_file_read` when its `conversation` is the role's
  current binding and `status_file_stale` when it names another, or `unknown` with
  `status_file_missing` when the channel wrote none and `status_file_unreadable` when the file or
  its directory cannot be read or is malformed. The scheduled review reports the same cases as
  `channel-unresolved` and `channel-unknown` [brief exceptions](review.md#stored-brief). Neither
  check is clearance or proof of a connected channel, and neither changes `failed_layer` or the
  exit status.

Claude diagnosis uses only `claude agents --json` and an exact session ID match. Session
reported state does not provide native history, queue or authoritative question state. Channel
connection remains unknown: a configured spool or receipt alone does not prove a connected
channel, acceptance or handling. Reports contain normalized codes and nonsecret references,
never message bodies, raw errors, environments or authentication material.

`messageChannelStateDir(layout, conversationId)` returns
`<reviewDir>/messages/recipients/<conversationId>/unblock` on the legacy path, or
`<stateRoot>/transport/messages/recipients/<conversationId>/unblock` with an active work protocol,
without creating state. An already
active Claude session's existing channel process includes its exact conversation's generic bus
alongside game bus directories by default.
Doctor reports the generic reference even if absent; neither the reference nor directory
presence proves a connected channel. No inactive frontend or additional channel is started.

### Selected runner commands

Delivery Kit invokes the CK package's versioned
`@andornaut/coordination-kit/build/store` export `runRoleSuccessorV1`.
For each invocation, keep DK's version 1 admission open with
`withRoleAdmissionV1(dkBinding, callback)` from
`@andornaut/coordination-kit/build/shared`. Inside that callback call the
managed CK entry with the same directory, epoch and open receipt digest.
Use `consumer: "deliveryKit"` and its own deployed build digest in
`dkBinding`. Use `consumer: "coordinationKit"` and the deployed CK build
digest in `ckBinding`.

```ts
const result = await withRoleAdmissionV1(dkBinding, () =>
  runRoleSuccessorV1(provider, input, ckBinding, argv, nativeProvider),
);
```

Use these argument arrays without workspace overrides.

| Operation       | Arguments                                                  | Selected access |
| --------------- | ---------------------------------------------------------- | --------------- |
| Probe           | `["--version", "--json"]`                                  | Inspect         |
| Deliver         | `["review", "deliver", "--app", appId, "--slot", isoSlot]` | Command         |
| Ingest          | `["events", "ingest", "--app", appId]`                     | Command         |
| Inspect a brief | `["review", "show", "--app", appId, "--slot", isoSlot]`    | Inspect         |

Probe each qualified build using the admitted entry without a native provider.
Its schema 1 response contains the package `version` and `distSha256` of the
CLI built alongside the managed library. This digest identifies the companion
CLI bytes. The deployed `buildSha256` separately qualifies the package selected
by the owner. Install and verify that exact package before calling its library.
Compare the probe to the qualified artifact and require matching identity on
the later runner responses. Do not spawn the raw CLI as an alternative path.

Wrong or stale consumer pins, a closed epoch or loss of owner qualification
refuse the operation. Treat an exception, nonzero exit or lost output as a
failed or ambiguous call and reconcile the exact operation before retrying.
Each call retains admission through its journal write, receipt or cursor, and
fenced output. Retrying the same app and slot returns the saved result after
checking its recorded brief hash when present.

The optional native provider qualifies only its exact Codex recipient and
canonical receipt root. Review probes and runner wakes are limited to that
custody. Other recipients retain their durable messages without a native send,
and review reports unavailable native coverage. A later admitted review can
wake a pending recipient under its own qualified custody.
