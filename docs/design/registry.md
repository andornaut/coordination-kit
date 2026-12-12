# Registry

The [registry](../reference/registry.md) records each role's ownership, worktree and conversation ID per harness.
Every writer holds `registry.lock`, rejects a changed revision and writes durably. Each send
resolves the recipient's effective harness from its role override or the registry default, then
that harness's conversation ID, and caches nothing. A missing ID is `unavailable`, never
clearance. Harness selection changes only the explicitly selected roles' overrides; readiness
probes and the harness doctor send nothing and activate nothing.

A Claude `/clear` gives the session a new conversation ID. `session start` rebinds the role
when the caller's transcript header proves a `clear` derivation from exactly one role's current
effective Claude binding, the role is neither held nor in an open handoff, and the registry
revision is unchanged since the read. It replaces only that role's `conversations.claude`. Every
other case keeps the existing fence refusals, and Codex is unchanged.

Reference: [registry](../reference/registry.md).

## Stable role identity

The [restored mapping plan](../reference/commands.md#prepare-and-check-a-role-mapping-plan)
pairs one public name with one immutable stored shared role. The audit resolves the
public name to the existing key before evaluating obligations and projects typed
route endpoints back to the public name. The projection digest covers each table's
ordered lookup keys and rows after replay. Journal bytes, historical actors, reminder
dispositions, handoff hold IDs and active conversation bindings remain intact.

Activation requires a versioned registry contract enforced by all readers and
writers. Session identity, work ownership, review, message and wake paths must
resolve public input consistently and keep stored keys on append and replay.
An old client must refuse the new format. Delivery Kit and coordinator consumers
must attest to the same mapping digest and registry revision for app routes,
report recipients, worker parents, native queues and bus ownership. CLI version
and executable digest alone cannot establish that adoption.

The [recovery API](../reference/registry.md#recover-a-restored-identity) lets
consumers test name conversion on the same pinned evidence. Both the single-app
Delivery Kit adapter and the multi-app coordinator adapter must preserve native
operator matching, stored bus ownership and permission checks. Translate external
report recipients and worker parents before registry lookup. Keep conversation
uniqueness checks and stored receipt identity. The coordinator must also scope
session contacts, role catalogues and checkpoint paths by stored identity.
A verified reports extract covers one host and cannot attest to running readers.

Before publication a writer must exclude concurrent selection, append, registry
and route changes, drain outstanding handoffs and deliveries, and recheck the
approval, selector, head, config, registry, target absence and consumer evidence.
Recovery must select one durable identity version across those paths. A detached
plan lock protects only plan publication. No runtime reader loads this file.

### Transfer supersession in a restored audit

A registry acceptance alone proves neither activation nor abandonment. The
[detached supersession record](../reference/commands.md#qualify-a-stale-accepted-transfer)
qualifies one exact accepted entry that includes the stored role. Each member
needs active ownership, an unambiguous effective binding and a later, direct
journal session with matching actor and payload. A worker session cannot substitute.

A remaining checkpoint, matching journal handoff, open handoff for a participant,
related active role or app hold, shared marker or checkpoint, activation reference
or overlapping unresolved transfer blocks qualification. Separate confirmed
transfers and unrelated work holds remain in force. The operator must independently
establish acceptance time and external clearance. Approval is scoped to this
detached migration audit. The journal, registry and historical markers stay intact.
No live handoff, selection or release guard consumes the record.

### Cutover and recovery boundary

[Unresolved carry-forward](../reference/commands.md#carry-forward-an-unresolved-accepted-transfer)
retains an acceptance without asserting it was completed or superseded. The
current role and session witnesses are independently pinned. Historical unknowns
remain visible after recovery. Losing the prior entry would remove evidence
without addressing stale clients.

Use the [owner-controlled cutover API](../reference/registry.md#control-a-role-cutover)
for selection, forward recovery and selected reads. The synchronous storage
operations below are internal. Restored audits still return `canApply: false`.
No production lease provider is installed. The
[shared admission protocol](../reference/registry.md#shared-admission-before-selection)
serializes closure and drains participating operations with flock. Its durable
stop survives lock release. External effects and legacy paths still require
independent owner control.

1. Drain old writers and readers, including in-flight external effects. Hold
   exclusive control across selection and recovery. Establish current role
   authority from active registry bindings and direct session events. Recheck
   holds, handoffs, route reports and consumer adoption. Pin the independent
   restored plan against this exact state. Any intervening append or revision
   requires fresh evidence before starting.
2. Obtain separate cutover approval for that plan and the three qualified
   consumer builds. Carry-forward, if needed, requires its own earlier decision.
   An unresolved acceptance without an approved disposition blocks selection.
3. Call `selectRoleCutover(context, lease, request)` with the canonical primary
   checkout `root`, the full pinned `plan` accepted by `recoverRoleIdentity` and
   the pinned `drain` and `approval` files and the owner operation lock. Under the registry and existing tail writer locks CK verifies
   the primary authority, reset checkpoint, current registry, clean tail, head
   and replay digest. It publishes a pending schema 2 registry at revision
   N+1 containing the unchanged registry, fences the predecessor, persists
   `successor-<id>/role-successor.json` bound to the selected envelope and
   atomically marks that registry selected at the same revision.
4. On interruption keep all clients drained. Repeat selection only with the
   same approval, plan and exclusive control. A pending registry blocks ordinary
   opens. A selected registry permits exact readback after a lost reply. Never
   reconstruct a missing selected successor or guess a different approval.
5. After confirmed selection switch the lease to selected and call
   `openRoleContinuation(context, lease, request)` on each restart. Keep the
   restore, plan, evidence, approval, original checkpoint, frozen tail and
   successor together. Replay starts with the existing reset and all surviving
   keys. The next event extends the fenced hash. Resolve public names through
   the returned identity lookup before using the internal store. Structured
   actors and role references must retain stored IDs. Reduced bodies stay
   unavailable.

The exact schema 1 approval has `action` equal to `approve-role-cutover`, a
fresh canonical UUID `id`, a distinct `q-...` decision in `decision`, the
approved `head`, `selection`, `storedRole`, `publicRole`, `authorityDigest`,
`registryDigest`, `registryRevision`, `mappingSha256`, `drainSha256` and `consumers`. The
latter binds nonzero lowercase SHA-256 digests for `coordinationKit`,
`appCoordinator` and `deliveryKit`. A digest cannot establish authorization.
The trusted owner must validate the decision and hold a continuous writer
fence. Its synchronous `lease.current()` must return `schema: 1` and attest the approval file digest
as `approvalSha256`, the approval UUID as `epoch`, `drainSha256`, the same
authority, original registry digest, mapping
digest and consumer pins, `unknowns: []` and either `phase: "drained"` at
source revision N or `phase: "selected"` at N+1. Pending recovery retains
the drained source epoch. Stop on any ambiguity or loss of control.

Before any fence, abandoning the plan leaves the source unchanged. After a fence
there is no supported in-place rollback. Never remove a fence or restore a
registry alone. Restoring a complete pre-cutover snapshot after successor writes
would discard every later append, registry update and acknowledgement, while
external deliveries could already have happened. Keep both generations and
reconcile external effects before resuming. No such loss is authorised here.

Operational publication still requires qualified owners.

- CK must qualify the remaining commands, including session and worker
  verification, review, wake, ingest and remaining mutating paths. This
  contract freezes registry changes, binding rotation and maintenance. Existing
  clients reject schema 2. The returned store is a trusted storage interface
  and does not authorize command callers.
- App Coordinator must authenticate approvals, keep stale writers stopped,
  qualify catalog, session and review routing, pin schema 2 reports separately
  when applicable, and adopt stored IDs in multi-app grant and receipt checks.
- Delivery Kit must drain runner and queue effects and qualify single-app
  grant, native operator, bus owner, addressing and receipt readers. A storage
  lock cannot retract an external delivery.

### Selected command readers

The internal dispatcher accepts `main(io, argv, { lease, request })` for a
selected epoch. Each invocation requires the explicit canonical primary path
via `--coordinator-root` or `--root`. It reopens the pinned plan and registry,
checks the immutable predecessor, and inspects the continuation read-only.
A prepared continuation blocks the read without sync or recovery. CK rechecks
the authority, checkpoint, selector, lease and head before emitting JSON.
A changed head requires a fresh invocation. The dispatcher owns a single
read-only store through output. The context supplies that same store and an
isolated registry view at the selected revision with the original stored keys.
The versioned lease attests generation ownership. It grants no caller identity.
A pending registry also fences preopened legacy stores on refresh.
The CLI process never obtains this port from arguments, environment variables
or a receipt. The same command handlers and services run for both generations.

- `question list`, `hold list` and `decision list` resolve public `--role`
  before filtering. They translate owners, decision authors and role policy
  targets on output.
- `msg inbox --peek` and `inbox --peek` use ordinary message role selection.
  Explicit and repository default names use the public spelling. A sole
  configured key and legacy native lookup already identify a stored role.
  Query by that key and display public endpoints without recording delivery.
- `msg status ID` reads metadata, retention, transfer and wake evidence by
  stored identity. Body access is unavailable.

Existing JSON schema 1 and option parsing apply. Public names appear in typed
role fields. Record IDs, prose, evidence, links and journal bytes stay unchanged.
A retired input name, unsupported command, unqualified reader or lost lease
returns exit 1 with no result. Parser usage errors return exit 2. Ordinary
clients cannot use the pending registry before the journal fence or open the
selected continuation. These inspection commands never write, wake or acknowledge.

The [successor deployment](../reference/registry.md#open-a-qualified-successor)
uses the same dispatcher and generation context. Its extra authority covers
inbox collection, retention and completion. The registry, checkpoint and
selector pins remain fixed while the successor tail advances. Each transaction
checks the deployment and owner witness under shared admission, then rechecks
the selector before commit. Publication checks the resulting head. A lost
reply can follow a durable commit. Preserve receipts and reconcile by ID.
[Selected messages](../reference/registry.md#selected-messages-and-native-custody)
also support transfer and decision records. A separate native custody provider
can supply a verified caller, guarded Codex route or
[exact Claude channel](../reference/registry.md#selected-claude-notifications). The admission lock spans
claim, transport, receipt and journal completion. Lost custody can leave a
durable claim without a completion. Reconcile external evidence before resuming.
No resident service is enabled. A selected writer projects worker records
using the selected revision and only a preceding review from the successor
tail. [Worker inspection](../reference/registry.md#selected-worker-lineage)
uses the same lineage checks and grants no child authority.

App Coordinator must provide continuous exclusion across resident clients and
external effects. CK's registry and journal locks cover local storage only.
Delivery Kit must hold its runner and queue drain through the same transition.
Each consumer must attest its exact build, epoch and routing coverage before
the owner supplies the lease. Consumer digests alone cannot grant access.

## Work items

| ID      | Title                                              | Link                                                                                       |
| ------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| ck-0043 | Rebind a Claude role after /clear in session start | [ck-0043.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0043.md) |
