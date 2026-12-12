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

The isolated continuation test in `src/commands/roleRestore.test.ts` exercises a
possible storage transition. It uses a private registry format and a separate
successor journal. No installed command reads or publishes that format.

1. Recheck the exact mapping, registry, selector and tail under writer exclusion.
   A pending registry version rejects schema 1 readers and writers. While both
   locks are held, fence the old tail at its verified sequence and hash.
2. After interruption at either fence, keep clients stopped. Resume only the
   exact pinned transition. Revalidate the predecessor before selecting a
   successor. A different plan, head, registry or checkpoint requires investigation.
3. Replay the original reset checkpoint and frozen tail, then append to a
   separate tail starting at the original head with all prior deduplication keys.
   Use stored roles for ownership, actors, records and event payloads. Resolve
   public names at the command boundary.

The test preserves all surviving event bytes and projected obligations. Previously
reduced bodies stay unavailable. It exercises message send, duplicate handling,
inbox collection and restart. It cannot establish native delivery, worker
adoption, external file routing, live registry updates or maintenance support.

Before any fence, abandoning the plan leaves the source unchanged. After a fence
there is no supported in-place rollback. Never remove a fence or restore a
registry alone. Restoring a complete pre-cutover snapshot after successor writes
would discard every later append, registry update and acknowledgement, while
external deliveries could already have happened. Keep both generations and
reconcile external effects before resuming. No such loss is authorised here.

Operational publication still requires a production registry and journal
selector, pinned restart and writer checks on all paths, and migration-aware
authority, routing, worker, session, queue and maintenance consumers. Drain or
fence resident processes before activation. A storage lock cannot retract a
wake already handed to a native transport.

## Work items

| ID      | Title                                              | Link                                                                                       |
| ------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| ck-0043 | Rebind a Claude role after /clear in session start | [ck-0043.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0043.md) |
