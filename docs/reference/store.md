# Coordination store

The coordination store behind the `msg`, `work`, `graph`, `question`, `hold`, `decision`,
`session` and `handoff` commands: its schema, the library API, the writer fence, wakes, questions, holds and decisions,
runner event ingest, work records, the decision graph and imported requests.

## Everyday operations

- [Read, handle or retain a message](#message-lifecycle).
- [Check wake outcomes and inbox fallback](#wakes).
- [Record questions, holds and decisions](#questions-holds-and-decisions).
- [Track approved work and record evidence](#work-records).

Workspace operators can use [temporary artifact tracking](#temporary-artifacts) and
[compaction planning](#compaction-planning) when maintaining an established journal.
Setup and everyday coordination require neither procedure.

## Location and settings

The append-only filesystem journal is authoritative. Standalone projects and canonical
shared workspaces keep one journal at `.coordination-kit/coordination/` in the primary
checkout. Existing shared installations selected by `config.json` keep using
`var/coordination/` until the [in-place layout migration](../guides/upgrading.md#migrate-an-existing-workspace).
Read-only commands leave a fresh checkout untouched. The first successful write records an
authority receipt and its source-fence witness.

An already activated filesystem store reuses its journal and existing authority receipt.
If a legacy database or sidecar exists without active file authority, the store refuses to
initialize with `file-authority-legacy-state`.
See the [filesystem authority requirements](../guides/upgrading.md#filesystem-authority).
Wake endpoints and exported artifacts use the existing [state root](configuration.md#state).
The JavaScript query indexes are rebuilt in memory from committed events.

## Filesystem layout

The following example shows filesystem records for Archie. Sequence numbers and
record IDs are illustrative. Subdirectories appear as records are written.

```text
.coordination-kit/coordination/
├── journal/
│   ├── writer.lock
│   ├── batches/0000000000000001.json
│   └── keys/<event-key-sha256>.json
├── roles/
│   ├── archies-dog-walks%2Fart/
│   │   └── messages/originals/<message-id>.json
│   └── archies-dog-walks%2Ftech/
│       ├── messages/dispositions/<message-id>/42.json
│       ├── questions/<question-id>/43.json
│       ├── holds/<hold-id>/44.json
│       └── workers/<verified-worker-id>/work/archies-dog-walks/<work-id>/45.json
├── coordinator/
│   ├── holds/<policy-hold-id>/46.json
│   ├── compaction-policies/<policy-id>/51.json
│   ├── handoffs/<handoff-id>/47.json
│   ├── delivery/48.json
│   └── reviews/49.json
└── legacy/quarantine/50.json
```

| Path                                   | Meaning                                                                                                                                                                        |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `source-fence.json`                    | The witness for the sibling `coordination-authority.json` authority receipt.                                                                                                   |
| `journal/batches/<first-seq>.json`     | Immutable commit manifest with the event range, hash chain and exact companion path digests. The filename is the first sequence padded to 16 decimal digits.                   |
| `journal/keys/`, `journal/writer.lock` | Per-event idempotency index and bounded journal writer lock. A pending transaction may leave prepare or staging files in `journal/` for recovery.                              |
| `roles/<encoded-role>/messages/`       | Sender-owned originals and separate recipient-owned dispositions by exact message ID and event sequence. `%2F` encodes a slash in a game role key.                             |
| `roles/<encoded-role>/`                | Per-role inbox reads and wakes, sessions, work, requests, questions, decisions and holds. Verified worker work records can use a child namespace under the actual parent role. |
| `coordinator/`                         | Policy holds, compaction policies, handoff records, runner ingest and scheduled review evidence.                                                                               |
| `legacy/quarantine/`                   | Events or event parts whose ownership or scope could not be verified. They stay available as evidence with their reason.                                                       |

Preserve any existing authority receipt, qualification and source-fence records when upgrading.
A companion path carries authority only when a committed batch names its exact digest. The next
writer recovers uncommitted preparation. Use the CLI to read and change coordination state.
Keep the journal, companion records and authority metadata out of Git, and retain independent
backups outside the checkout. See [configuration and Git boundaries](configuration.md#state).

## Temporary artifacts

Record a verified reference in the existing work, task, or message when consumers can resolve
it for as long as needed. Examples include a commit and path, a published asset and checksum,
or an existing evidence record. Verify the match and consumer access before releasing a copy.

Keep a disposable payload only for a current need that a reference cannot serve. Record the
consumer and reason in its purpose. Each exact path has one registry-bound owner and links to
its existing work, task, or operation.

1. On creation, the owner or responsible parent runs `artifact track` with the exact absolute
   payload path, an existing `--work REPO:ID`, `--task ID`, or `--operation message:UUID`, a purpose,
   and a concrete expiry or release boundary. An operation must name a stored message, and the
   role recording it must be its sender or recipient.
2. Before relying on the payload, confirm its owner and purpose with `artifact list`. Use the
   existing work, task, or operation to make the consumer and its release visible to the owner.
   If a report, decision, or later check still needs the artifact, keep that dependency visible.
3. When the last consumer releases the artifact, verify that no live work, hold, job, handoff,
   or other dependency still needs it. Preserve the small durable evidence needed to verify the
   result. The recorded owner removes the exact disposable payload under the workspace's cleanup
   authority while the ownership record is open. Then run
   `artifact close --path ABSOLUTE --tracked-seq SEQ --evidence REF` using `trackedSeq` from the
   receipt or list. The sequence distinguishes later reuse of the same path.

Expiry is a review boundary. The recorded owner remains responsible until explicit release,
including after the linked work closes. Tracking and closing change store records only.

### After shipment

Record the work ID, repository, exact shipped Git revision, compact outcome, and relevant
check and delivery IDs in the [work record](work-files.md#verification). Use the shipped
source to trace the change. Retire generated proof files, logs, screenshots, input snapshots,
and build outputs once their current use ends. Historical proof bundles need no byte-for-byte
reconstruction. Keep published distribution assets, required recovery copies, and payloads
with a current consumer, open decision, or explicit hold. Record the owner, reason, and
release boundary for each retained payload. Live operational data follows its own controls,
including the [wake receipt retirement rules](#wakes).

For cleanup, pass the known scratch parents explicitly to `artifact list --under ABSOLUTE_DIR`
to audit their immediate entries. A present path with a matching closed receipt is reported
separately from orphans. Check the exact payload and any live dependencies before removal. Resolve
unavailable paths before making a cleanup decision about them.

## Compaction planning

The read-only filesystem plan counts up to 100 recent closed originals per recipient by
verified close sequence. Each recognized routine source stream has its own 100-event
window by committed sequence. Initial routine streams cover session starts per role and
scheduled ticks per game with no stage status, work list or commit SHA. The report keeps
other event kinds protected, including runner outcomes, wake and reminder evidence,
questions, decisions, approvals, holds and handoffs.

Only handled or superseded originals outside the window enter the replacement check.
A recipient's terminal close sets the close sequence. An imported original that is already
handled or superseded closes at its import sequence until the recipient retains or closes it
again. Open or retained originals, unknown ownership or close order, unresolved delivery and
dependencies of open or unresolved messages stay protected. A delivery attempt is an unconfirmed
import or a wake or reminder that no consumption, release or final outcome resolved. It stays
unresolved until the recipient's valid close follows the latest attempt that includes the message.
Dependencies follow `message`, `msg` and `reply` links. Aged originals require evidence that their
owner verified a durable replacement and reconciled live references. Aged routine events
require a verified checkpoint covering state, evidence, runner identity, cursors and keys.
Both proofs bind to the exact journal head and registry revision. Without proof the plan
reports aged items and their protection reasons. Dates and references remain in the
existing authoritative records.

Each stream counts originals or events once. `bodyBytes` measures raw message text in
UTF-8. `payloadBytes` includes its JSON encoding and other payload fields.
`journalBytes` is the canonical UTF-8 event size, including the event envelope.
`metadataBytes` is the difference between `journalBytes` and `payloadBytes`.
The report supplies `diskSavingsBytes: null`. Batch separators, companion copies,
filesystem allocation and future checkpoint data determine physical savings.

A qualified replay prefix binds its reduced entries to an independently verified
receipt. The query index checks each reduced entry against that receipt and checks
ordinary events against their original hashes. Rebuild repeats these checks.
The first tail event must extend the original checkpoint head by one sequence.
Projected closed messages keep their identity, links, dates and disposition.
A body lookup or history entry reports `bodyExpired: true` when its
body was removed. A legacy empty string remains a present body. Export keeps
replayable sends in `messages` and puts expired send metadata in `expiredMessages`
when present. Close evidence stays in `closes`.

The current manifest commits event hashes and companion digests. Expiration needs a
separately qualified generation that preserves live projections, key and disposition
resolution, rollback evidence and the chain anchor while removing retired payloads from
active replay. Qualification rehearses concurrent writes, interruption, retry, rebuild
and independent restore. Activation qualifies the approved selection again at the live head
and registry binding under a writer reservation held only for that step. Keep loose
copies and backups through the review. Pruning after that review requires a separate decision.

## Filesystem compaction runbook

Run these commands from the primary workspace checkout.
Use the existing scheduled review and operator approval lane.

Verify journal writer custody independently of deployment outcome. A runner's
`deploy-pending` marker records delivery work that may still need attention after
its CI watcher exits. Preserve the marker and confirm the required writer idle
conditions, reporter backlog and reservation-aware version before activation.
The activation command separately proves custody with the registry lock, exact
journal reservation and generation fence.

1. Run `store compaction plan` and record the exact head and registry revision. Confirm the
   decisions, approvals, open or retained messages and other material evidence that must remain
   accessible. Restore a separate full copy of the selected compactable filesystem authority
   from backup. Include its selector, checkpoint files, selected tail, permanently fenced
   predecessor journals, keys and committed companions. Use an absolute real path outside the
   checkout and current state, with independent regular files. Exclude every transient
   `compaction-reservation.json` from the restored copy. Preserve external runner cursors and
   receipts at their existing paths.
2. Use a JSON evidence file with schema 1, the restore's `head` and the plan's `registryRevision`,
   `messages`, and `routineEventSequences`. The restore head is the base head the user approves.
   For each message give its exact `id`, `owner`, `closeSeq`, and `replacement`. The owner's
   terminal close must list that durable reference in its evidence. The owner verifies the
   replacement and reconciles live references before inclusion. List routine event sequence
   numbers only after verifying their place in the restored history and confirming the state,
   evidence, cursor and key coverage. Both arrays may be empty. A candidate needs at least one
   exact original that passes the plan's eligibility checks. Entries reported as
   `already-compacted` retain their original sequence, key, hash and proof. Leave them out of the
   new evidence.
3. Run prepare with the independent restore, evidence and a new absolute receipt path outside
   the checkout, current state and restored copy. Prepare takes no reservation, so writers
   continue. It qualifies the selection on the restore at the base head, checks that the live
   journal through the base head holds the restore's exact events and companion records, else
   `checkpoint-restore-mismatch`, and writes only the receipt. The schema 2 receipt records its
   `id`, `baseHead`, `cutoverId`, `registryRevision`, `evidenceDigest`, `restoreDigest`,
   `restored` path and `selectionDigest`. The selection digest is the SHA256 of the canonical JSON
   `{"messages":[{"bodySha256","id"}],"routineEvents":[{"hash","seq"}]}`, sorted by `id` and
   `seq`, which binds each selected body and routine event. Keep the receipt, evidence and
   restore together through the review.
4. Obtain explicit activation approval for that receipt ID and preserve its evidence. The
   approval covers the exact selection at the base head, so writes after preparation do not
   invalidate it. Invoke activate with the same restore, evidence and receipt, the receipt ID and
   the approval reference. The coordinator verifies approval. The command rechecks the inputs,
   registry and receipt and qualifies the selection on the restore again. It then reserves the
   live head under the writer lock, with the receipt ID as the request ID and a new acquisition
   `nonce`, and refuses with:
   - `compaction-custody-changed: authority` when the file authority is not the receipt's
     `cutoverId`;
   - `compaction-custody-changed: selection` when the selected checkpoint is neither the one the
     restore was prepared from nor this receipt's;
   - `compaction-custody-changed: writer` when another acquisition holds the writer;
   - `checkpoint-restore-mismatch` when the live journal through the base head differs from the
     restore;
   - `compaction-selection-changed` when the planner, run again over the full history to the live
     head, protects a selected original, for example after a later write references, reopens or
     retains it;
   - `checkpoint-source-head-changed` when a writer that does not honour the reservation appends
     during activation.

   Otherwise activation builds the checkpoint at the live head, permanently fences the old
   journal, selects the checkpoint and releases the reservation. Only the selection is reduced,
   and every selected event is at or below the base head, so the restore holds every removed
   body. Events after the base head stay unreduced. The output adds `checkpoint` with the
   selected `digest` and `head`. Reservation-aware writes refuse with `compaction-reserved` only
   while activation runs. A refusal before the permanent fence releases the reservation and
   leaves the store otherwise unchanged. A reservation held by another acquisition stays in place.
   The selected journal accepts writes after activation. If activation is interrupted, retry
   the same activation: it adopts the reservation it left, or resumes from the fence.

5. Cancel takes the request UUID, acquisition UUID, head and revision. It releases a reservation
   still recorded for that acquisition and reports `released: true`, or reports
   `released: false` when the journal holds none. To release the reservation of an interrupted
   activation instead of retrying it, use the receipt ID and the `nonce`, `head` and
   `registryRevision` recorded in `compaction-reservation.json`. Cancel does not revoke a
   prepared receipt: an unapproved receipt stays inactive. A registry change requires a new plan,
   evidence and receipt. After fencing, use the exact activation retry. A partial receipt from
   interrupted prepare can remain at its exclusive path. Use a new path for requalification.
   Keep the restored backup and all loose copies until the operator separately authorizes
   cleanup.

`store compaction reserve` parks reservation-aware writers at an exact head without preparing a
checkpoint. The reservation file is `coordination/compaction-reservation.json` under the
[state directory](configuration.md#state) for the initial journal, or the root of the selected
tail. While it is held, activation refuses with `compaction-custody-changed: writer`.

Repeat the same procedure for the next generation. Activation reserves the selected tail.
The successor checkpoint binds the predecessor's exact ID, head and digest. Activation
permanently fences that tail and selects the successor with a fresh tail. The restore
check verifies the committed manifests and companion hashes from each predecessor. Exact retry
uses the same receipt while its predecessor or that receipt remains selected. An older receipt
cannot move the selector back.

Keep the selected and predecessor checkpoint files, permanent fences, committed batch manifests,
per-event keys and every companion named by a manifest in both the live chain and independent
restore. Future repeat qualification reads these files. A separate cleanup review can assess
unreferenced loose copies. Preserve the committed chain even after that review.

The retained journals and restored copy contain the original bodies. There is no scheduled activation or cleanup. Before a second activation, follow the
[repeat compaction compatibility requirements](../guides/upgrading.md#repeat-filesystem-compaction).

## Transferring an unresolved message

The addressed recipient's `msg done` or `msg retain` records collection for
the exact original in the same transaction if closure or retention comes
before an inbox pull. Other uncollected originals keep their delivery and
wake state. Retrying a terminal disposition does not create a new receipt.
A worker-attributed disposition uses an existing collection from the bound
role owner.
Exact disposition collection has its own event. A role address can record
collection without claiming native provenance.

Use `msg transfer ID --to TARGET --evidence REF` once the recipient has collected the original
and the remaining action has a canonical home. A target is approved and
started work (`work:REPOSITORY:WORK_ID`), an owner-recorded pending decision
(`question:ID`), or an open successor (`message:ID`) that links to
the original. The transfer records the destination, owner and evidence in
the same close event. An identical retry remains a no-op after closure.

When the destination belongs to another role, collect that role's
acceptance addressed from the destination owner to the original recipient. The acceptance
links the original with `message=ID` and the target with its exact link kind
and reference, and marks `event-kind=message-transfer-accepted`. Supply its
ID with `--acceptance`. Keep unresolved originals retained with a named owner
and a concrete required action.

The scheduled review queues overdue dependencies in one packet per owner.
The original, owner and required action identify the dependency. A retry or
new deadline for the same dependency reuses the key stored in the review
record independently of the packet. The packet keeps the original open and
uses the recipient's existing wake guards.

## Prune closed message history without a copy

Use `store history prune` for routine pruning in a file-backed workspace.
Preview reads the selected journal and replays the reduced checkpoint in memory.
It reports the current head, active-state verification, eligible counts, proposed
retirement digest and peak storage estimate. It creates no files.

The storage check counts allocated blocks across the coordinator's runtime and
handoff paths, the external state root, the runner state and the journal. Add
`--account-path ABSOLUTE_PATH` for each workspace bookkeeping location outside
those roots, including any existing temporary copies. The check includes the
checkpoint and transaction metadata that can exist before old files are removed.
An operation can proceed only if its staging fits below the 10 GB bookkeeping
ceiling and on the filesystem that holds the journal.

Pass `--target-bytes BYTES` to measure progress toward a one-time target for the
same accounted roots. For 1 GB, use `1000000000`. Preview subtracts verified
single-link retirement files and adds the retained checkpoint and metadata allowance.
It reports whether the plan reduces allocated storage and reaches the target.
The target is informational. Peak staging and free-space admission still govern
apply, and an already selected prune can finish under its original approval.

Use `--retire-projections` to include derived files in the retired source generations.
The plan qualifies only recognized role and coordinator projections that match the
complete event or a reproducible inbox or message projection from the verified replacement
checkpoint. Files named by journal evidence,
files with extra provenance, and unknown or altered files stay in place. Apply retains
the authority fences and leaves independent restores and runner cursors untouched.
Before approving, verify that no pinned restore, archive receipt, or direct consumer
requires those projections or the pre-selection ancestry.

Adopt a checkpoint schema 4 reader on every affected path and drain affected
writers and delivery observers before applying. Run the preview, review its
scope and storage figures, then use
`store history prune --apply --plan-sha256 SHA256 --approval REF` with the
same accounting paths and measurement options. Apply verifies the head, registry and delivery cursor
snapshot before selection. A file-change refusal identifies the failed check and the first 16 hex
digits of the SHA-256 of its journal-relative path. A new batch beyond the captured live head
makes the preview stale. Capture a fresh preview at a quiet boundary. The command keeps the runner cursors in place,
fences the old writer and removes verified eligible history files. It writes
the selected checkpoint, a
temporary path-and-digest inventory for recovery and a compact result receipt.

For an explicitly approved single body cited by a live imported work retention, pass
`--retire-retained-body ID:BODY_SHA256:RETENTION_SEQ:RETENTION_EVENT_HASH` to both
preview and apply. The exception applies only to that ID in the authenticated
`work.retained.reason` field. The recorded reason, owner, next boundary and
original metadata remain in the journal. Other live references still protect
the body. This mode preserves unrelated bodies and transport events.
It refuses when the selected checkpoint still carries recoverable archived bodies.
It cannot be combined with projection or wake receipt retirement.

If interrupted, rerun apply with the exact plan, approval and accounting paths.
Once selection is committed, retirement can resume even if the new journal has
accepted writes. Hold or question state, current deduplication, unresolved
originals and the exact bodies referenced by live work remain in the
selected journal. The recorded keys for attempted review wakes survive.
Unknown files and copies outside the verified allowlist stay
under their current owners.

## Forward-only message history reset

Use this operator sequence after adopting the lifecycle fixes and draining
affected writers. The restore must be an independent copy at the exact
journal head. Keep its active companion files and external runner cursors.

1. Run `store history reset plan --restore ABSOLUTE_DIR`. It replays the
   proposed reset in memory and prints its inventory, digest and file manifest.
2. Run `store history reset prepare --restore ABSOLUTE_DIR --plan-sha256 SHA256
--receipt ABSOLUTE_FILE`. It verifies the plan and writes an external
   receipt. Save the returned receipt digest.
3. With explicit activation approval, run `store history reset activate
--restore ABSOLUTE_DIR --receipt ABSOLUTE_FILE --receipt-sha256 SHA256
--approval REF`. Save its JSON output as the selection receipt. Reopen
   the selected journal and verify its first subsequent write.
4. Run `store history reset retire --restore ABSOLUTE_DIR --receipt ABSOLUTE_FILE
--receipt-sha256 SHA256 --selection ABSOLUTE_FILE` for the deletion preview.
   Review the exact paths. Supply `--apply --retirement-sha256 SHA256
--approval REF` only after separate physical-retirement approval.

Activation requires the same head, registry and cursor snapshot. Retirement
leaves the selected journal, active evidence, runner cursors and old writer
fence in place. The manifest excludes unknown paths. Keep the independent
restore until the operator's retention decision. Adopt a compatible reader
on every live path before selection. Older readers cannot open the reset
checkpoint format.

## One-time closed-history compaction

Use this form only for an explicitly approved one-time reduction of aged closed message bodies.
The approval replaces the requirement for an individual durable replacement for each selected
body. It preserves the 100 most recent closed originals per recipient and the other protections
for unresolved delivery, operational references, active work, questions, decisions, recovery and
transitive references. Protections are evaluated over the full restored history. Selection and
exclusion lists include only the exact IDs from the audited cohort file. Routine event compaction
stays in the ordinary procedure.

The planner checks every link of a candidate. Reduction keeps the links and removes only the body,
so a link to an immutable or external object never leaves the body as its only copy.

- `message`, `msg` and `reply` links must name a known original, and protection of the linking
  message extends to the target.
- `artifact`, `commit`, `event`, `event-kind`, `evidence`, `policy`, `release`, `review` and
  `unblock-recipient` links are inert.
- A `work` or `question` link refuses the candidate unless its item is verifiably closed. A
  `handoff` link always refuses it.
- An authenticated answer record closes its question even if writing the decision to Markdown
  failed. A writeback result cannot prove a question was answered. Conflicting or unverified
  question transitions keep linked bodies protected.
- Any other kind, or a malformed link, refuses it as `unknown-operational-reference`. An open
  `work` or `question` reference takes precedence in the reported reason.

An expired body alone creates no retention obligation for linked bodies. Independent
protections still follow links through expired messages. The planner reports the expired
original as `already-compacted` and preserves its ID, metadata, links and checkpoint proof.

The cohort file is schema 1 with state `requested-cohort-not-activation-evidence`. It records the
audit's `head`, `registryRevision`, `window`, `count` and `originals`. Each original records
`id`, `owner`, `originalSeq`, `closeSeq`, `disposition` and `bodySha256`. The audit head must
match the restore head or a verified ancestor of it. The audit registry revision must be at or
below the current revision. A later plan can therefore apply current protections to the same
audited IDs.

For a superseded legacy import whose sole original link is `worker-target`, explicit approval
of the exact cohort can cover that link. Set `legacyWorkerTarget` to its exact native worker UUID,
set `disposition` to `superseded` and use the import sequence for both `originalSeq` and
`closeSeq`. The import must already carry the superseded state. The planner checks the worker
target, recipient and body digest against the restored journal. For example, one entry in the
cohort's `originals` array could be:

```json
{
  "id": "legacy-original",
  "owner": "example/tech",
  "originalSeq": 12,
  "closeSeq": 12,
  "disposition": "superseded",
  "bodySha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "legacyWorkerTarget": "12345678-1234-4234-8234-123456789abc"
}
```

All existing protections still apply. The prepared receipt binds the exact cohort digest, and
activation qualifies the selection again against the live history. The original link is retained
in the checkpoint. Standing policies continue to protect this legacy link.

For an exact, approved superseded legacy import flagged by the `complete` body-token
heuristic, set `legacyCompleteToken` to `true` and use the import sequence for both
`originalSeq` and `closeSeq`. Qualification checks the token and exact body digest in
the restore. Canonical review and bus references remain protected, along with open work,
questions, message links and all other eligibility checks. An entry with both legacy
markers must qualify each one. The exception applies only to the approved one-time
cohort. Ordinary and standing-policy compaction continue to protect these bodies.

An exact one-original cohort can qualify a handled legacy duplicate that cannot
match a delivery SHA. Set `disposition` to `handled`, use the import sequence
for `originalSeq` and `closeSeq`, and supply `legacyHandledDuplicate` with
`survivorId`, `survivorSeq` and `recipientReceiptId`. Both imports must be
handled transport imports with the same self-recipient, body and evidence. The
candidate must have no links or structured references. The earlier survivor
must contain the full body and its original worker-target link. The receipt
must be a native message from that recipient naming both IDs and linking the
determination evidence. Restore and live qualification both check these
conditions. The survivor and unrelated originals remain outside the selection.
The receipt establishes recipient disposition. Activation still requires
approval for the exact prepared activation receipt.

For an approved legacy import that still has closed-request references, list the exact
references in `closedRequestReferences`. Each entry names the `request` ID and the
journal `seq` of its source reference or close reason. List entries in sequence order
and use the original import sequence for both `originalSeq` and `closeSeq`.
Qualification verifies the unchanged original body in an independent restore and requires
an authenticated close by each importing request's owner. It preserves the source fields
and original IDs. Any other reference still applies, even when it appears in the same event.
This exception requires the exact one-time cohort and does not apply to standing policy.

Use the same independent restore and writer-custody checks as the
[filesystem compaction runbook](#filesystem-compaction-runbook). Keep decisions, approvals,
receipts and archives accessible. Use absolute paths outside the checkout and authoritative state
for the restore, plan, evidence and receipt. Keep the evidence and receipt outside the restore.
In the examples, shell variables stand for those paths and the operator's exact references and IDs.
Set `approval_ref` to the existing user decision that authorizes this one-time scope. Set `cohort`
to the audited file's absolute path and `cohort_sha256` to the approved SHA256 of its raw bytes.
Keep the file byte-identical through activation.

1. Run the read-only plan on the independent restore and save the output. Replay proof runs in
   memory and reports state equivalence, the head and event count, covered projections, and the
   count and byte size of removed bodies.

   ```sh
   coordination-kit --root "$workspace" store compaction plan \
     --closed-history "$approval_ref" --cohort "$cohort" --cohort-sha256 "$cohort_sha256" \
     --restore "$restore" > "$plan"
   ```

   Review the exact IDs and protection reasons. An empty selection reports `replay: null` and
   `evidence: null` and ends the procedure. Otherwise, confirm `replay.stateEquivalent` and
   extract the evidence for both later commands. The plan and evidence both record `cohortSha256`.
   The schema 3 recipe binds the cohort digest, approval and exact selection to the cutover,
   `baseHead` and registry revision.

   ```sh
   jq -e '.evidence' "$plan" > "$evidence"
   ```

2. Prepare with a fresh receipt path and the same approval, cohort, digest, restore and evidence.
   Prepare takes no reservation.

   ```sh
   coordination-kit --root "$workspace" store compaction prepare \
     --closed-history "$approval_ref" --cohort "$cohort" --cohort-sha256 "$cohort_sha256" \
     --restore "$restore" --evidence "$evidence" --receipt "$receipt"
   ```

3. Obtain explicit activation approval for the exact returned receipt ID and preserve it. Run
   activate with that receipt ID and approval. Activation reserves the live head only while it
   runs, qualifies the selection again over the full history to that head, including replay
   equivalence, and refuses with `compaction-selection-changed` when a later write protects a
   selected original.

   ```sh
   coordination-kit --root "$workspace" store compaction activate "$receipt_id" \
     --closed-history "$approval_ref" --cohort "$cohort" --cohort-sha256 "$cohort_sha256" \
     --restore "$restore" --evidence "$evidence" \
     --receipt "$receipt" --approval "$activation_ref"
   ```

4. Verify that the selected checkpoint serves the expected metadata and reports `bodyExpired: true`
   for the selected originals. Confirm that protected bodies and non-body projections stay
   accessible. Preserve the independent restore and committed journal chain. Use the same
   [cancellation or exact retry rules](#filesystem-compaction-runbook) if interrupted.

The selected bodies become unavailable from the active checkpoint. The retained history,
predecessor journals and independent restore still carry the original data. Disk reclamation and
automatic activation are outside this procedure.

## One-time legacy archive

Use the one-time closed-history procedure with `"legacyArchive": true` on the
cohort file. Freeze one inventory at an audited journal head. Keep only exact
historical originals whose bodies are recoverable from the verified restore and
whose current owners and references can be accounted for. The same cohort file
records each ID, original and close sequence, recipient and body digest. Use
the import sequence as the close sequence for an import-time disposition.
Keep open work, pending decisions, unverified aliases and unique operational
evidence out of the approved selection.

The mode accepts a terminal transport import, a transport import with a later
authenticated recipient close, or a bound recipient close of a historical
notice with a verified exact source edge. It rechecks delivery, blocked paths,
active requests and protected evidence. For an authenticated closed request it
can preserve the exact source and closure reference while the original body
remains available in the restore. Unknown and active references still protect the
original. A plan with any excluded original has no preparation evidence.
Review the exact eligible set and obtain approval for the cohort digest before
preparation. Activation requires the existing separate approval for the receipt.

A historical worker route requires an explicit `archiveWorkerRoute` on the exact
cohort entry. Record `target`, `parentReceiptId`, `parentReceiptSeq`, `evidence`
and `evidenceSha256`. Review the original ID, owner, body digest and route against
the exact parent evidence before approving the cohort. The planner checks the
recipient parent's native receipt and its evidence link against the restored
journal. The archive preserves the recorded route, import provenance and other
protections. It supplies no worker delivery or handling evidence.

For an original with authenticated closed-request references, an
`archiveReviewOpen` list can bind exact historical `review.brief.open`
positions. Each entry records the event `seq` and zero-based `index` of the
full original ID. The planner verifies the generated review event, exact
position and a newer review for that game which omits the original. It checks
those conditions again at activation. The cohort leaves the historical arrays
intact. Unlisted positions, current open lists, other review fields and
operational references retain their protections.

An `archiveDecline` entry can also bind the exact `promptSeq` and `replySeq`
of a recipient-attested decline recorded before the authenticated close. The
planner validates both decision receipts against the original ID and body
digest. It preserves the prompt and reply events and scopes the exception to
their original-ID fields. Other decision fields and references retain their
protections.

For exact completed-work chains, set `archiveWorkChain: true` and `window: 0`
in a legacy archive cohort. List only collected, handled native originals
reachable from its proved citations. A root entry's `archiveWorkCitation`
binds its exact `work.blocked.reason` or `work.evidence.ref` field. It records
the citation, resolution, deployment, deployed evidence and owner finish
sequences, plus the replacement reference and audited artifact digests.
A merge acknowledgment also records its exact recipient close sequence.
Review the replacement and deployment bytes before approving the cohort
digest. The planner verifies the journal links, rechecks later work changes
and preserves every additional reference. Approved lists of historical
review positions receive the same exact-position and newer-review checks.
This mode changes no checkpoint or event format.

An archived body leaves its original ID, digest, links, and disposition in active
replay. Body reads report `bodyArchived` as `import-only` or `recipient-closed`.
An import-only record supplies no new evidence of a historical owner close.
The archived checkpoint retains only the fingerprints necessary to preserve
legacy delivery deduplication. The archive format requires a qualified reader
on every active writer and ingest path before activation.

Keep the independently verified restore and a copy of the **activation output**
in evidence custody. That receipt binds the exact restored source. The
workspace maintainer can check and recover one original body using
`store compaction archive read MESSAGE_ID --receipt ABSOLUTE_FILE`. The
command verifies the selected checkpoint's lineage, restore commitment, and
original identity and digest. Reuse of the pinned restore directory would
break recovery for that receipt.

For new messages, record exact recipient collection and closure through the
normal lifecycle. Use full IDs in typed message, work and question references.
Let delivery ingest record canonical completion keys. This keeps later
eligibility independent of legacy prose and import-time disposition.

## Standing closed-history policy

A standing policy replaces the cohort file and the per-run activation approval for recurring
closed-history compaction. The user approves the policy once. Each run derives its cohort from
the policy and cites the policy as its approval. The
[one-time procedure](#one-time-closed-history-compaction) describes the shared protections.
Qualifying and activating either form requires an independent restore, evidence, a receipt, and
replay and writer-custody checks.

Keep the active policy and deployed versions in place until the upgrade is qualified. Upgrade
the binaries used to record, plan, prepare and activate a zero-window policy. Its journal event
carries a compatibility window of 100 per recipient and `zeroFloor: true`. Earlier readers can
replay the event with that floor. Qualifying the zero-window selection requires a reader that
understands the marker. See [upgrading Coordination Kit](../guides/upgrading.md).

Use the user's explicit approval to record a policy such as the following.

```sh
coordination-kit --root "$workspace" store compaction policy set "$policy" \
  --scope all --window 0 --min-age-days 0 --approval "$user_ref"
```

- `--scope` is `all`, `role:ROLE` for one registered role, or `app:APP` for the roles of a
  configured app, read at each run. It covers originals addressed to those recipients.
- `--window 0 --min-age-days 0` applies no count or age floor. Eligible handled and verified
  superseded bodies, including eligible generated review summaries, can expire on the next
  completed pass. The explicit policy approval covers each eligible body without a separate
  allowance for that original.
- A structured link to a verified completed or cancelled handoff resolves through its journal
  record in zero-window mode. Open handoffs, ambiguous history and independent references
  that need the original body still protect it.
- A positive `--window` keeps that many recent closed originals per recipient and must be at
  least 100. In that mode, `--min-age-days` measures from the original's close, or from the
  original itself if it has no close, to the restore's head event. A handled or superseded legacy
  import closes at its import.
- Set appends `compaction.policy-set` with `id`, `issuer`, `scope`, `window`, `minAgeDays`,
  `approval` and `revision`. Repeating identical terms is a no-op. Different terms for an active
  policy record the next revision, and receipts prepared under the previous revision refuse with
  `compaction-policy-changed`.
- `store compaction policy revoke ID --approval REF` appends `compaction.policy-revoked` with
  `id`, `issuer` and `approval`. Revocation is final: later plans, preparations and activations
  refuse with `compaction-policy-revoked`, and the ID cannot be set again.
- `store compaction policy list` prints `{schema, policies}` with each policy's terms, state,
  revision, issuer and approval references.

Zero-window qualification requires a verified recipient close. An imported disposition alone
leaves the body protected. A handled original needs proof of handling, which can come from the
durable structured records of a generated review. A superseded original needs a verified
successor.

Open or retained bodies, unresolved delivery, unverified dispositions, active dependencies and
still-needed sole evidence stay protected. In zero-window mode, closed messages outside the
policy scope protect linked bodies only when an independent protection applies. A live dependency
still protects its target through closed or already-expired messages. Expiring a body preserves
the original ID, disposition, links and deduplication information. Review the reported protection
reasons to identify bodies that still need an owner action or independently verified evidence.

### Preview a standing policy

Check whether the active policy has eligible bodies before making backup or restore copies.

```sh
coordination-kit --root "$workspace" store compaction plan --policy "$policy" --preview
```

The preview applies the same eligibility rules to the selected checkpoint and active committed
tail. Record `head` (sequence and hash), `registryRevision`, and the exact policy binding
(`policy.id`, `policy.revision`, `policy.seq` and `policy.hash`). Review `selectedCount`,
the selected IDs and the protection reasons in `excluded`. The preview checks for concurrent
changes to the observed state before returning results. It runs read-only and skips restore
creation, receipt preparation and replay-equivalence checks.

If `selectedCount` is zero, end the pass before making copies. If it is positive, take a fresh
independent restore and run the full qualification below. Only a qualified plan produces the
evidence required by prepare and activate.

### Qualify and apply a standing policy

Run each step from the primary workspace checkout. Take the independent restore after the policy
was recorded, as in the [runbook](#filesystem-compaction-runbook).

1. Plan with the policy instead of a cohort, review the output and extract the evidence.

   ```sh
   coordination-kit --root "$workspace" store compaction plan \
     --policy "$policy" --restore "$restore" > "$plan"
   jq -e '.evidence' "$plan" > "$evidence"
   ```

   The policy must be active at the restore head, and that revision must still be active in the
   live journal, else `compaction-policy-missing`, `compaction-policy-revoked` or
   `compaction-policy-changed`. The cohort is every original to a covered recipient that meets the
   age rule. `selected` and `excluded` list only cohort members. Open, retained, referenced,
   within-window and otherwise protected members appear in `excluded` with their reason and are
   never selected. The output adds `policy`, with the `id`, `revision`, `seq` and `hash` of the
   binding `compaction.policy-set` event and its terms, and `cohort: {count, sha256}`, the SHA256
   of the canonical JSON array of selected IDs. The schema 1 recipe in `evidence` has
   `kind: "closed-history-policy"`, `baseHead`, `cohort`, `cutoverId`, `policy`,
   `registryRevision` and `selected`.

2. Prepare with a fresh receipt path. Prepare checks the policy binding in the live journal again.
   The schema 2 receipt adds `policy` (`id`, `revision`, `seq` and `hash`) and `cohort`.

   ```sh
   coordination-kit --root "$workspace" store compaction prepare \
     --policy "$policy" --restore "$restore" --evidence "$evidence" --receipt "$receipt"
   ```

3. Activate with the returned receipt ID and no `--approval`. Under the reservation, activation
   checks that the bound revision is still the active policy in the live journal, else it refuses
   with `compaction-policy-revoked` or `compaction-policy-changed` and releases the reservation
   before the fence. It qualifies the selection as the one-time activation does. The output's `approval` is the
   policy's approval reference.

   ```sh
   coordination-kit --root "$workspace" store compaction activate "$receipt_id" \
     --policy "$policy" --restore "$restore" --evidence "$evidence" \
     --receipt "$receipt"
   ```

4. Verify the result and keep the restore as in step 4 of the one-time procedure.

`--policy` cannot be combined with `--closed-history`, `--cohort`, `--cohort-sha256` or the
activation `--approval`.

## Schema

The committed journal is append-only.

| Field      | Content                                                                                                   |
| ---------- | --------------------------------------------------------------------------------------------------------- |
| `seq`      | 1, 2, 3, ... in commit order.                                                                             |
| `key`      | Unique idempotency key, one per command (`msg.sent:<id>`, `msg.closed:<id>`, `msg.imported:<id>`, ...).   |
| `kind`     | Dotted lower-case kind, such as `msg.sent`.                                                               |
| `actor`    | The role address, native conversation ID if recorded, and optional worker attribution.                    |
| `at`       | ISO 8601 UTC time of the write.                                                                           |
| `payload`  | The canonical JSON payload: keys sorted at every depth, no whitespace.                                    |
| `prevHash` | The previous event's `hash`; 64 zeros for seq 1.                                                          |
| `hash`     | sha256 of `prevHash`, a newline and the canonical JSON of `{actor, at, key, kind, payload, schema, seq}`. |

In-memory projection maps derived from committed events:

- `messages`: one row per message with its sender, recipient, intent, body, `body_sha256`, links,
  state (`sent`, `delivered`, `handled`, `retained` or `superseded`), `unconfirmed`, delivery and
  close times, work ID, superseding ID, evidence, retention and legacy provenance. Look up messages by recipient, sender or ID.
- `wake_state`: per recipient, `pending` (a send since its last pull) and the `outstanding` wake.
- `wakes`: the wake log, one row per claimed or guarded wake with its harness, conversation,
  count, outcome and detail.

- `bus_events`: one row per runner event, unique per (game, type, key), indexed by (game, sha).
- `bus_completes`: one row per (game, sha) COMPLETE with its source, message ID and work IDs.
- `bus_work`: each work ID once per game, with the commit whose COMPLETE first listed it.
- `review_briefs`: one row per (game, slot) stored review brief with its recipient and message ID.

- `work`: one row per (repository, work ID) with its owner, state, parent, start, ready and finish
  times and open block ([work records](#work-records)). A record's finish status and successors
  are read from its `work.finished` event.
- `work_evidence`: one row per stage record: stage, commit, reference, source and actor.
- `work_retained`: one row per retained item of a work item: owner, reason and next boundary.
- `questions`: one row per question with its owning role, title, work ID, options, state
  (`pending`, `answered` or `cancelled`), opening and closing times, the answering decision and
  the cancellation reason.
- `question_answers`: the exact answer, its recording sequence, its work item (null until
  supplied) and its Markdown projection status.
- `decisions`: one row per decision, `{id, work, n, question, by, at, role, supersedes, text}`,
  unique per `(work, n)`, where `id` is `<work>/D<n>` and `supersedes` is `<work>/D<k>` or null.
- `requests`: one row per [imported request](#requests) with its owner, kind, summary, ledger
  state, question status, source, named work IDs, reason, required owner and close.
- `policy_holds`: one row per coordinator-issued user hold with issuer, exact scope and the
  approval references for set and release.
- `compaction_policies`: one row per [standing closed-history policy](#standing-closed-history-policy)
  with its issuer, latest revision and its event's `seq` and `hash`, terms, approval, state and
  revocation.
- `holds`: one row per hold with its owning role (null for an imported hold without one), scope,
  covered work items, source, ledger state, reason, state (`active` or `released`) and times.
- `sessions`: the latest `session.started` per role: harness, native ID, CLI version and time.
  Historical rows retain their recorded `cwd`. New rows project it as `null`.
- `handoffs`: one row per handoff with its scope, from and to harness, state and opening and update
  times; `handoff_roles` holds each role's source harness and ready and active times.

Event kinds: `msg.sent`, `msg.imported`, `inbox.read`, `msg.closed`, `msg.retained`,
`wake.claimed`, `wake.completed`, `wake.guarded`, `wake.rearmed`, `bus.event`, `bus.complete`,
`review.brief`, `store.cutover`, `work.started`, `work.evidence`, `work.blocked`,
`work.unblocked`, `work.ready`, `work.finished`, `work.retained`, `question.opened`,
`question.answer-recorded`, `question.answer-work`, `question.answered`, `question.projection`,
`question.cancelled`,
`hold.set`, `hold.released`, `hold.imported`, `compaction.policy-set`, `compaction.policy-revoked`,
`request.imported`, `request.closed`, `store.retired`, `session.started`, `handoff.opened`,
`handoff.ready`, `handoff.state` and `handoff.active`. A kind with no projection is still stored and chained, so a
later projection can read it on its next rebuild. A journal may also hold `reminder.claimed`,
`reminder.settled`, `notice.consumed` and `notice.released` from the retired reminder ledger and
native notice proofs, and generated coordinator attention as ordinary messages. They replay
without error: a notice ends the exact outstanding wake it names, an attention message closed with
`attention-source-cleared` keeps no delivery time, and the reminder kinds project nothing.
Compaction still qualifies these events.

Reconstructing reminder files uses the recorded actor. Both reminder kinds retain
their coordinator records under `coordinator/reminders/<id>/<seq>.json` for the historical
`game-coordinator` actor, including a null native ID, even after that role leaves the
registry. A different or missing role retains the `coordinator-actor-unverified`
quarantine disposition. A new registry name cannot confer historical authority.

`store rebuild` verifies the selected checkpoint and tail, or the full journal hash chain, and
replays the committed events into fresh in-memory maps. `Store.verify()` checks the same history.

## Message lifecycle

1. `msg send` commits the original (ID, sender, recipient, intent, body, body hash, links) as
   `msg.sent` and marks the recipient wake-pending. Nothing native happens before that commit.
2. It then attempts at most one wake (below). The wake outcome never changes message state.
3. The recipient's own `msg inbox` records every listed `sent` message as `delivered` in one
   `inbox.read` event, which also clears its pending and outstanding wake. A read with nothing
   new and no wake state writes nothing.
4. The recipient records one disposition with `msg done ID` (`handled`, or `superseded` with
   `--superseded-by`), or `msg retain ID` with an owner, reason and next boundary. A retained
   message stays open and can be retained again or closed. The next scheduled review is the
   default boundary. Set an explicit boundary when the workspace has no review schedule. A close or retention of a message
   still `sent` also sets its delivery time, since the recipient acted on it.

Both commands accept repeatable `--evidence REF` links. `msg status ID` exposes the evidence
alongside the disposition. A retention that omits evidence keeps the existing refs. A retention
with evidence replaces them with the supplied set.

Only the recipient can deliver, close or retain its own messages (`not-recipient`). Repeating a
send with the same ID and identical content, or the same close, is a no-op reported with
`duplicate: true`; any other reuse is `id-conflict` or `already-closed`. A send without an ID
gets a fresh UUID. Use `msg send UUID` with the same UUID on every retry.

### Unverified originals

Sender verification describes recorded attribution. A recipient may handle a durable original
without an extra sender decision, including originals stored before this change. Work, delivery
and other actions linked by the message still use their own approvals and evidence.
An imported original can carry `unconfirmed: true` as evidence of uncertain historical
delivery. Transfer still requires an exact collection of the source, a live
destination and any required owner acceptance. The historical flag remains visible.

Use a [linked question](messages.md#record-an-explicit-user-decision) when an
action requires a user decision. The question stores the original message ID
and body digest along with the prompt, choices and answer. Existing
`msg decide` receipts remain visible in the inbox and `msg status`.
Historical declines retain their terminal `handled` state and decision receipt.

`msg send` refuses a body over 1 MiB (`body-too-large`) and a body or retention text that matches
a secret shape (`secret-shaped-body`). The shapes favour recall over precision; a refused body
that holds no secret is rephrased:

| Shape             | Matches                                                                                  |
| ----------------- | ---------------------------------------------------------------------------------------- |
| `private-key`     | A PEM or PGP `BEGIN ... PRIVATE KEY` armour line.                                        |
| `github-token`    | `ghp_`, `gho_`, `ghu_`, `ghs_` or `ghr_` and 36 or more alphanumerics; `github_pat_...`. |
| `anthropic-key`   | `sk-ant-` and 20 or more key characters.                                                 |
| `openai-key`      | `sk-`, optionally `proj-` or `svcacct-`, and 32 or more key characters.                  |
| `aws-access-key`  | `AKIA` or `ASIA` and 16 upper-case alphanumerics.                                        |
| `google-api-key`  | `AIza` and 35 key characters.                                                            |
| `slack-token`     | `xoxa-`, `xoxb-`, `xoxe-`, `xoxo-`, `xoxp-`, `xoxr-` or `xoxs-` and 10 or more.          |
| `npm-token`       | `npm_` and 36 alphanumerics.                                                             |
| `jwt`             | Three dot-separated base64url segments, the first two starting `eyJ`.                    |
| `bearer-token`    | `Bearer` followed by 24 or more token characters.                                        |
| `url-credentials` | A URL with a `user:password@` part of 6 or more password characters.                     |

## Writer fence

Exact native writers resolve their current binding. These include
`request close`, work writes,
own question and hold writes, `session start`, `handoff ready` and `handoff active`.
Routine messages accept [role addresses](messages.md#store-messages).
Sends without a selected role or native match can use `[unbound]`. That address carries
queue intent and no native ID or worker attribution. The guarded wake and recipient lifecycle apply.

The caller is the registry role whose effective harness
conversation ID equals the caller's native ID. The native ID is `--native-id ID`, else, for each
role, the variable of that role's effective harness: `CLAUDE_CODE_SESSION_ID` for Claude and
`CODEX_THREAD_ID` for Codex. A Claude ID in `CODEX_THREAD_ID`, or the reverse, binds nothing.

| Refusal               | Cause                                                                           |
| --------------------- | ------------------------------------------------------------------------------- |
| `caller-unidentified` | No `--native-id` and neither variable set.                                      |
| `caller-unbound`      | No role's effective binding equals the native ID.                               |
| `caller-ambiguous`    | More than one role matches, such as both variables set and each binding a role. |
| `invalid-native-id`   | `--native-id` is not a canonical UUID.                                          |

`harness select` rotates the binding, so the fence follows it with no other step. There are no
epochs, claims or enrollment. Every send reads `registry.json` in the selected state directory. The one
exception that writes a binding is `session start`, which may
[rebind a Claude role after /clear](#rebind-after-clear) before the fence admits the caller.

A worker writes under its parent's binding. `--worker NAME` records an attribution beside the
role on the event and the message. It is not verified: any caller bound to the role may name any
worker, so it is a label for reading history, not an identity. A Codex child has its own
`CODEX_THREAD_ID`, which binds no role; see [Codex workers](#codex-workers).

### Dispatch and worker records

Use the existing work ID and owner when dispatching an item. To record a worker's
session or checkout, add `--dispatch SESSION_OR_CHECKOUT` when starting the work.
The note supplies routing context in the work record. Repeating the start with a
different note returns `dispatch-conflict`.
Use the owner record or explicit operator confirmation to route a request to
finish or pause. The owner can start the item, record the worker's result and
check status with the same work ID even when historical spawn details are
unavailable. Preserve any pending question or hold when arranging a pause.

Exact session binding still applies when operating on a native queue. Verify
that affected writers have drained before changing the journal or checkout, and
confirm current authority before transferring ownership.

### Codex workers

Under file authority, a Codex child of a role's bound Codex conversation can start an approved
item that the role owns, linked to a parent item, then record that item's `implemented`
evidence and mark it ready. It runs from its own environment, without `--native-id`:

```sh
coordination-kit work start CHILD_ID --parent REPOSITORY:PARENT_ID --worker NAME --root REPO
coordination-kit work evidence CHILD_ID --stage implemented --sha SHA --worker NAME --root REPO
coordination-kit work ready CHILD_ID --worker NAME --root REPO
```

Before these verbs the CLI reads the caller's own `CODEX_THREAD_ID` with `thread/read` on the
[Codex control socket](registry.md#scoped-harness-doctor). The fence admits the caller as the
role when the thread binds no role, the app-server reports it was spawned by exactly one active
Codex role's bound conversation, and the role is not held. The event records the role, the
child's native ID and the `--worker` label; `evidence` and `ready` also require that the same
child started the item. Every other write, including `work finish` and starting an unlinked
item, needs the role's own binding. An explicit `--native-id`, a worker label, a different
parent, a spawn source that names another parent or an unreachable control socket leaves the
caller `caller-unbound`.

## Operator commands

Coordination Kit assumes operators with access to the workspace and its state are authorized.
Operator commands can run outside a registered conversation. Examples include store export
and maintenance, message status and history with bodies, runner review delivery and event
ingest, policy holds, harness selection, and opening or advancing a handoff. The workspace
registry still resolves target roles, routes and bindings.

Filesystem access and locking, registry revisions, journal writer coordination, lifecycle
approval references, holds and wake guards still apply. Configure filesystem access to the
store and its backups for the people and processes trusted to operate the workspace.

## Wakes

A wake carries no message payload. Both harnesses use the same wording.

> Coordination Kit notice. Collect your durable inbox with
> `coordination-kit msg inbox --role ROLE --include-body`. Act now on requests
> already within your authority. Prompt the user only if an action requires their decision.

The role is the only substitution. A wake grants no additional authority.
The store keeps the unread count and exact IDs as internal evidence. One adapter per harness
delivers the notice to the role's current binding:

- Claude: the store writes the role's [wake file](review.md#wake-files) through `writeWakeFile`,
  which advances `seq` by one. The file is keyed by role, so the channel serving the role
  announces it whichever conversation the role is bound to, including after a
  [rebind after /clear](#rebind-after-clear). Historical selected Claude
  claims retain `channelId` and `sessionHash`. An accepted completion can record
  `claudeSeq`. Notification receipts remain separate.
- Codex: one control-socket `thread/queue/add` through the guarded queue path, with a receipt at
  `wake/codex/<wake-id>.json` beside the store.

Definitive Codex outcomes retain a compact proof in the existing journal. An exact retry
can recover the accepted queue ID or the refusal from that proof after a receipt is removed.
Ordinary Codex claims record `textFormat: "action-v1"`. Replay preserves the original
bytes of `neutral` notices and the original count on older claims without a format.
An unknown format cannot reconstruct a receipt. All three forms suppress another
wake for the same role in the native queue. Older clients cannot reconstruct
`action-v1` proofs. Upgrade queue readers before mixing versions.

For a renamed recipient, an `action-address-v1` claim keeps the stored key
in `role` and the exact public notice address in `noticeRole`. Reconstruct
the action notice from that address. Queue guards check both addresses.
Existing claims and receipts keep their original bytes. Require readers
that understand this format before opening the replacement route.

To preview retirement of one inactive, checkpointed receipt, use
`store history prune --retire-wake-receipt UUID`. Apply the exact plan with the same UUID,
`--apply --plan-sha256 SHA256 --approval REF`, after all affected readers and maintenance writers support journal proofs. The command verifies the receipt bytes and the selected proof under the existing
UUID lock. It keeps the lock, and a repeated apply against the same selection reports
the file already absent. Journal pruning preserves definitive proofs. Sending, ambiguous
and legacy receipts without a definitive journal proof remain in place.

A wake is attempted only when the recipient is wake-pending, has `sent` messages and has no
outstanding wake for its current binding. Before claiming it, the store checks the registry: an
unregistered, unbound or held recipient (`ownership` not `active`, or `phase` `held` or
`source-held`) gets no wake. Then the store guard (`questionHoldGuard`, the default `storeGuard`
port of `wakeRecipient`) withholds it while the recipient has a pending question or an active
hold with scope `role`, logged `guarded` with `recipient-question-pending` or
`recipient-hold-active`. User policy holds for the exact role or its game withhold wakes with
`recipient-policy-hold-active`. Work-scoped holds and role-owned game holds apply at work start.
The guard is checked when claiming a wake and again before native delivery.

For Codex the queue path also checks, on one control connection, that the thread takes direct
input, waits on no question or approval (`state-unavailable` otherwise) and has a completed or
in-progress latest turn, and that no earlier wake for the role is still queued
(`native-notice-already-queued` on a match). An [unverified queue read](messages.md#store-messages)
also withholds the wake. A guard refusal is
logged as `guarded` and leaves nothing outstanding. An identical send returns the original's
recorded evidence without a native attempt.

Pulling the durable inbox clears the outstanding wake on either harness. An original arriving
behind an outstanding wake records `wake.coalesced` with its own ID and the prior wake reference.
A rebind leaves the earlier binding's outstanding wake unmatched, so the next send wakes the new
binding once.

The scheduled review is the rearm backstop. After storing its brief, it can rearm the wake of
each recipient with actionable unread originals and send one wake through its adapter.
Generic inbox copies of earlier scheduled briefs remain readable and are passive.
Pending questions withhold send-time wakes and the review's wakes to peer roles, including
`--intent unblock` messages. The scheduled brief recipient retains its review backstop.
Role holds, policy holds and native input guards still apply. A wake never answers or clears
a prompt or hold. When the owner answers or cancels its question or releases its hold, the
command attempts one guarded wake. If that wake is deferred and originals are still unread,
the result reports their count under `wake.inboxPending` and names the inbox command to run
at a safe boundary. The hint leaves the messages unread. An answer without a work ID closes
the question too. A refused `question answer` leaves the question pending and adds a `Hint:` line naming the
question and the role whose send-time wakes it still withholds. The scheduled brief reports a
role whose own pending question withheld send-time wakes for originals still unread as
[`wake-question-guarded`](review.md#stored-brief).

Wake claims and refusals record the exact unread original IDs. `message_wakes` is an additive
projection rebuilt from those events. Older events without original IDs yield unknown evidence,
even when the recipient has other wake records. `msg status`, `msg inbox --peek` and the scheduled
brief expose reason codes and safe references without native payloads. Peek and review leave
delivery and handling to the recipient. Recorded reason codes from earlier wake guards, such as
`decision-marker-absent`, stay readable.

## Workspace wake pause

Workspace Kit uses `setWorkspaceWakePaused(layout, true)` before stopping
workspace frontends. The transition waits for in-flight automatic wakes. While
paused, messages still commit and recipients can read their inbox, but new
automatic wakes are gated. The pause preserves registry bindings and role holds.

After a verified workspace start, use `setWorkspaceWakePaused(layout, false)`.
A Claude channel can then announce its saved wake. Codex input already accepted
before the pause remains in the native queue. Startup inbox collection handles
pending originals.

## Message history

`msg history` prints message events in seq order without bodies. With `--include-body`,
`msg.sent` and `msg.imported` events in the selected history include available bodies.
Other events stay metadata.

## Questions, holds and decisions

Each record has a registered owner. Ordinary writes accept `--role ROLE`
or a repository-local `coordination-kit.role` setting. If neither is set, use
available native attribution, the record's owner for an existing question or
hold, or the sole registered role. Select the role explicitly when required
attribution is ambiguous. An explicitly selected role must agree with the
record's owner for updates that act on its behalf. Selected-generation commands
use their admitted native binding. A question record represents a prompt and
its durable answer.

### Questions

- `question open --title TEXT` records a pending question owned by the caller. Without an ID it
  gets the next role-scoped ID `q-<role>-<n>`, with `/` in a game role written as `-`
  (`q-archies-dog-walks-tech-3`), one above the highest such ID in the store. A retry that must
  not open a second question uses `question open Q` with the original ID; repeating it with the same owner, title, work and
  options is a no-op (`duplicate: true`), and any other reuse is `id-conflict`.
- `question answer Q [--work W] --text T [--by user] [--supersedes Dk]` closes the caller's
  pending question and durably records the exact answer in a `question.answer-recorded` event before
  Markdown projection. The recorded work ID is the default. An explicit ID must agree with the
  recorded link (`work-mismatch`). `--by` defaults to `user`.
- With no work ID from `--work`, the question or an earlier answer, the answer is recorded with
  `work: null`. It still closes the question and attempts the owner's guarded wake, but no decision
  is numbered: the output has `decision: null` and `workFile.reason` `question-work-required`.
  `--supersedes` names a decision of one work item, so it needs a work ID (a usage error without
  one).
- `question project Q [--work W]` retries the caller's stored answer without re-entering it.
  For an answer recorded without work, `--work` supplies the item in a `question.answer-work` event,
  then numbers and writes the decision into it. Without `--work` such an answer is
  `question-work-required`. Repeating the same work ID is a no-op, and a different one once the
  answer has a work ID is `work-mismatch`. The answer joins that item's numbering order when its
  work is recorded.
- `question project Q --store-only [--work W]` permanently keeps an already answered,
  linked, unnumbered question in the store. Optional `--work` must match the existing link.
  The original receipt stays intact. The command returns `decision: null` and
  `workFile.status: "store-only"`. It never accesses Markdown or consumes a number.
  Repeating the disposition, projecting again or repeating the exact answer leaves it unchanged.
- For other answers, repeating the same `question answer` retries the writeback, and a repeat that adds `--work`
  to an answer recorded without one supplies the work item as `question project --work` does. A
  different work ID from the recorded one is `work-mismatch`. Both verbs use the active owner
  binding.
- `question cancel Q --reason R` cancels the caller's pending question. Answering or
  cancelling a closed question is a no-op when it repeats the recorded close, else
  `already-closed`. Neither requires native evidence.
- `question close-legacy Q --reason R --approval REF` closes the caller's pending question
  opened under a Codex binding, citing the explicit user approval for the close as policy holds
  do. It appends `question.cancelled` with the reason and `approval`. A question opened on Claude
  is `legacy-question-required`; repeating the same close is a no-op.
- `--depends-on REPOSITORY:WORK_ID` on `question open` fences that exact work item at start, ready
  and finish on either harness. New `question.opened` events record the opener's `harness`.

Reasons and options are single lines with no secret shape. Native prompt titles preserve line
breaks and allow up to 4096 UTF-8 bytes. Decision text also goes into a public work file,
so it is one line of at most 1000 characters with no secret shape,
home-directory path, UUID or this machine's host name (`text-not-public`); the host name is read
at run time and never stored.

<a id="codex-question-recovery"></a>

### Native prompt presentation and recovery

Before presenting a Codex or Claude form in the owning conversation, use `question open` to
record its exact wording, ordered options and every dependent `--depends-on REPOSITORY:WORK_ID`.
Keep the returned question ID with the form. Repeated
`--option LABEL` takes ordered labels. Repeated `--option-json JSON` takes objects with a
`label` and optional `description`. `--work` separately names the decision Markdown target.
The journal records the opening conversation and harness.

- Record an explicit user answer with `question answer ID --text TEXT`. For a native prompt,
  `--by` must be `user`, its default. An accepted request, a default option, a timeout and an
  interrupted or undisplayed form provide no answer. The question stays pending. The owner can
  separately record an explicit cancellation and its reason with `question cancel`.
- When visibility is unknown, check the exact question in its owning conversation. If the
  owner needs to present it again, reuse the same record and options. The CLI records no live
  native request identity. Replay retains a historical Codex identity in `codex.native` and
  `codex.attempt` and on the pending-question wake blocker.

`question list`, session startup and reviews expose the recorded question independently of
native prompt visibility. Session startup includes the owning role's unread count. Messages
remain eligible for an explicit recipient inbox pull. Existing guarded native wakes still apply.
Only exact listed work dependencies are fenced at start, ready and finish under the store
transaction. Independent work retains its existing path.
The additional schema-1 question projections rebuild from the same event history.

### Decision lines

Projection reads `docs/work/<W>.md` in the main checkout of the caller's registered worktree's
repository. Once the file is readable, a `question.answered` event assigns a decision number one
above the highest in the store and the work file. An earlier unnumbered answer for the same work
item must be projected or marked store-only first (`decision-predecessor-pending`). A requested `--supersedes` must name
an existing number (`invalid-supersedes`).

```text
- D<n> (<by>, YYYY-MM-DD; answers <Q>[; supersedes D<k>]): <text>
```

The line uses the UTC date of the recorded answer. It is written atomically under `## Decisions`,
replacing a lone `None yet.` or inserting a missing line before the next higher number. The change
is left unstaged. Retrying verifies the exact line and restores a missing one, including after a
previously successful projection. A different line with the same number is preserved and reported
as `decision-line-conflict`.

The answer stays recorded when the worktree, main checkout, work file or Decisions section is
unavailable. In that case the command succeeds with `workFile.status: "failed"` and a reason. An
interruption before the first projection outcome leaves `question.answer.projection.status` at
`pending`. After a successful write or verification the status is `applied`. The numbered
`decision` is `null` until numbering succeeds. A legacy numbered decision can be checked or
repaired using the same command. Existing schema-1 stores acquire the answer projection when
opened by the updated CLI. Use that CLI for a rebuild after recording an answer receipt.

### Store-only upgrade

Before the first disposition, stop and drain every writer, including runners and embedded
CLI copies. Upgrade them together offline, verify the journal and rebuilt question and decision
views, then restart only upgraded writers. No existing receipts need migration. Mixed writers
and downgrades are unsupported. The schema-1 `question.projection` event reserves the
`question.answered:Q` key instead of allocating a decision. Compaction and generation reset
retain the event and key. Version 13.6.2 can read the event but ignores the disposition when
numbering. The reserved key blocks its writeback with `store_operation_failed` when it tries
to allocate a number. It can still block subsequent answers or record a file failure.

### Holds

`hold set H --scope work:W|role|app:A --reason R` records an active hold owned by the
caller; `role` scopes it to the owner itself. Repeating it with the same owner, scope and reason
while active is a no-op; any other reuse of the ID, including after release, is `id-conflict`.
`hold release H` releases the caller's own hold, including an imported
`approval-ledger:<id>` hold it owns; a repeated release is a no-op. Holds also gate `work start`
([hold seam](#hold-seam)). Historical `game:G` holds retain their effect and can be released.

### User policy holds

Use `hold policy-set H --scope S --reason R --approval REF` to record an explicit user
instruction. `REF` cites that instruction. `H` is a distinct `policy-` ID.
Set appends `hold.policy-set` with the ID, issuer, scope, reason and approval reference.

| Scope                     | Work starts covered                 | Wakes covered        |
| ------------------------- | ----------------------------------- | -------------------- |
| `role:ROLE`               | Items owned by the registered role  | The registered role  |
| `app:APP`                 | Items in the configured app         | Its registered roles |
| `work:REPOSITORY:WORK_ID` | That exact repository and work item | None                 |

`hold policy-release H --approval REF` appends `hold.policy-released` for the exact policy
hold. Release keeps independent questions and holds intact. It attempts existing guarded wakes
for the affected registered roles. Matching retries are idempotent. Released IDs stay in history.

`hold list`, work show and status expose the exact target, issuer and approval references under
`policy`. The store appends these events and checks covering holds and work-start admission
under the same write lock. The derived policy projection is added when an existing schema-1
store is opened by a CLI that supports it.

### Lists

`question list [--role R] [--state pending|answered|cancelled]`, `hold list [--role R]
[--state active|released]` and `decision list [--work W] [--role R]` take no caller and print
`{schema, questions}`, `{schema, holds}` and `{schema, decisions}` in recording order. Tracked
answered questions expose the exact answer and its latest projection outcome. The decision list
contains numbered decisions. An absent store reads as empty.

## Sessions and handoffs

`session start` runs at a role's startup or resume. It resolves the caller through the fence,
appends `session.started` with the role, harness, native ID and CLI version, and prints the
role, harness and bound conversation, the registry revision, phase and ownership, the checkpoint
`handoffs/<role key>/current.md` under the selected state directory (in a legacy `games`
layout, `handoffs/<scope>/current.md` with scope `games/<game>/<role>`, `kits/<kit>` or
`game-coordinator`),
counts of pending questions, active holds (including user policy holds for the role or game),
and open inbox messages (`sent`, `delivered` and `retained`), and each open handoff that
includes the role. A role whose phase is `held` or `source-held` is refused `session-held` with
the phase; an unbound caller gets the fence refusal unless the rebind below applies. Repeating it
appends another event.

The immediate result still includes `session.cwd`. New events omit the working directory.
Both formats count toward the session retention window. Only historical starts with a stored
`cwd` can be selected for directory reduction. Once a start without it ages
out of the window, the planner reports `session-cwd-absent` unless the event
was already compacted.

### Rebind after /clear

A Claude `/clear` starts a new conversation ID, which the fence refuses as `caller-unbound`.
After `/clear`, a Claude role runs `session start` before any other store verb.
`session start` then rebinds the role, and only when every condition holds:

- No `--native-id` was given, and `CLAUDE_CODE_SESSION_ID` is a canonical UUID.
- Exactly one transcript `<projects>/*/<id>.jsonl` exists, where `<projects>` is
  `$CLAUDE_CONFIG_DIR/projects`, or `$HOME/.claude/projects` without that variable.
- The transcript header (records before the first `user` or `assistant` record, within 64 KiB)
  holds exactly one `derived-from` record whose `sessionId` is the caller and whose single
  `sessions` entry has `type` `claude_code_session`, `via` `clear` and a valid `id`. Fork and
  resume lineage do not count.
- That `id` is the effective Claude conversation of exactly one role whose effective harness is
  Claude. The role's phase is not `held` or `source-held` (`session-held`), and no open handoff
  includes it.

The rebind writes `roles.<role>.conversations.claude` under the registry revision `session start`
read; a changed revision refuses `rotation-conflict`. The session then starts with the new
binding, and its output adds `rotation` with the old ID (`from`) and the new registry `revision`.
Any other failed condition keeps `caller-unbound`. The registry revision and that output are the
record of the rebind; `session.started` keeps its existing payload. Codex callers and every other
verb are unchanged.

A handoff moves a scope of roles from their current harness to `--to`.
The operator opens the handoff and records its state transitions. Each participating role records
its own readiness and activation.

| Command                      | Caller                    | From state                      | To state    | Requires                                  |
| ---------------------------- | ------------------------- | ------------------------------- | ----------- | ----------------------------------------- |
| `handoff open --scope ...`   | Operator                  | none                            | `preparing` | No open handoff covering any role.        |
| `handoff ready`              | each role, source binding | `preparing`                     | unchanged   | Sets the hold `handoff-<id>-<role>`.      |
| `handoff state ID prepared`  | Operator                  | `preparing`                     | `prepared`  | Every role ready (`handoff-not-ready`).   |
| `handoff state ID sent`      | Operator                  | `prepared`                      | `sent`      |                                           |
| `handoff active`             | each role, target binding | `sent`                          | unchanged   | Releases the role's handoff hold.         |
| `handoff state ID completed` | Operator                  | `sent`                          | `completed` | Every role active (`handoff-not-active`). |
| `handoff state ID cancelled` | Operator                  | `preparing`, `prepared`, `sent` | `cancelled` | Releases every handoff hold still active. |

- `--scope all` takes every registered role not already on the target harness; a named role
  already on it is `already-on-target`. The default ID is `h-<n>`. Repeating `open` with
  the same ID, scope and target, `ready`, `active` or the current state is a no-op; any other
  order is `invalid-transition`, `handoff-not-preparing` or `handoff-not-sent`.
- `handoff ready` and `handoff active` accept an ID or use the caller's open handoff; a role outside it
  is `not-in-handoff`. `ready` requires the caller's effective harness to be the role's source
  (`not-source`) and `active` the target (`not-target`).
- The handoff hold is a `role` hold owned by the role, so the [wake guard](#wakes) withholds wakes
  while the role sits ready and idle on its source harness. Once `harness select` binds the role on
  the handoff's target harness, the guard skips that hold, so the target session can be woken to
  run `handoff active`. The role's `handoff active` or the operator's `cancelled` releases it,
  then attempts one guarded wake.
- Order to complete: after `sent`, the operator runs `harness select`
  for the scope, then each target session runs `session start` and `handoff active`, then the operator sets
  `completed`. The fence admits a target session only after select, which also fences out the
  source sessions (`caller-unbound`).
- `handoff show [ID]` prints the handoff, else the latest, with per-role ready and active
  times and its holds.

## Runner events

`events ingest` reads the selected app's runner log into the store. From the primary
workspace checkout, use the installed CLI as follows.

```sh
node node_modules/@andornaut/coordination-kit/dist/cli.js review deliver \
  --app dashboard --slot "${scheduled_slot:?Set the scheduled ISO 8601 slot}"
node node_modules/@andornaut/coordination-kit/dist/cli.js review show --app dashboard
node node_modules/@andornaut/coordination-kit/dist/cli.js events ingest --app dashboard
```

The schema-1 response identifies the app as `appId`. Omit the selector on `review show`
to look across apps.

The runner alone writes `apps/<id>/bus/events.jsonl`, or
`games/<id>/bus/events.jsonl` with the `games` state directory name, under the
[app state root](configuration.md#workspace-configuration)
(one JSON object per line, `\n`-terminated, one
`O_APPEND` write under 4096 bytes) and rotates it to `events.<epochSeconds>.jsonl` when the cursor
offset equals its size and the size exceeds 1 MiB. Ingest is the only reader:

```json
{
  "schema": 1,
  "id": "sha256(appId\ntype\nkey)",
  "appId": "dashboard",
  "kind": "deploy",
  "type": "deploy_success",
  "key": "K",
  "at": "ISO",
  "sha": "40 hex or null",
  "status": "ok",
  "detail": "TEXT or null",
  "work": ["ck-0017"]
}
```

- Schema 1 accepts `appId` or the legacy `game` member. Both can appear when both equal
  the selected app ID. The event ID remains the SHA-256 of the app ID, event type and key
  separated by newlines. Ingest normalizes both input forms to the existing stored payload.
  Existing event identities, cursor format and path identities remain compatible.
- `kind` is `attempt`, `gate`, `push`, `ci`, `deploy` or `runner`; `status` is `ok`, `failed`,
  `blocked`, `skipped`, `timeout` or `null` for a type with no outcome (such as `attempt` or
  `runner.started`); `type` is the exact legacy kind string, such as
  `ci_success` or `blocked-full-gate`. A line with the wrong event ID, an absent or different
  app identity, or invalid JSON in this
  shape is malformed.
- Each complete malformed line is appended to `bus/events.quarantine.jsonl` and skipped. An
  unterminated last line of `events.jsonl` is never consumed; the runner terminates a torn tail at
  start and after a failed append. A rotated file has no writer left, so its unterminated tail is
  quarantined.
- Each valid line is committed once as a `bus.event` event with the unique key
  `bus.event:<id>`, unique per (game, type, key). Blocked events stay apart per type.
  Runner startup keeps its event identity and omits machine-local detail from the
  coordination event and its inbox notice.
- The initial `attempt` and its `attempt-captured` event share the attempt key. The capture
  carries the exact full `sha` for the verified gate snapshot or docs-only pinned push.
- Routine slot status, attempts, captures, progress and passing stage outcomes stay in the event
  history. A successful departure sends one COMPLETE. Failed, blocked and timed-out outcomes,
  runner startup and pin mismatch notices are sent separately from `delivery-kit` to
  `reports.recipient`, with message IDs derived from the event IDs.
- New COMPLETE notices link the exact contributing runner events. Compaction checks structured
  notice identity against the corresponding journal records before reducing a body. The
  canonical records and message links survive reduction. Historical bodies keep their existing
  protection rules.
- The events, their messages and any COMPLETE are one transaction. Then the recipient is woken,
  quarantined lines are appended, the cursor is written atomically, and only then are rotated
  files the cursor has passed deleted.

### COMPLETE

A commit's COMPLETE is derived once per (game, sha), as a `bus.complete` event with the key
`bus.complete:<game>:<sha>` and a message to `reports.recipient` whose ID derives from (game,
sha). It fires when, for that sha, a gate passed (`gate_passed` or another `ok` gate line, or
`skipped` for the docs-only `gate_skipped`), a push and CI are `ok`, and a deploy is `ok` or `skipped` (`deploy_disabled` for a
game without deployment). Other progress types never count. The synthetic `push` line a 6.1 runner
appends at its first start (detail `imported at 6.1 start`) is a normal push. Ingest never reads
the game's delivery configuration.

- `work` comes from the passing deploy event: the IDs whose work file became `status: done` since
  the previous COMPLETE, `[]` for none and `null` for unknown. Each work ID is recorded once per
  game; the first COMPLETE that lists it keeps it, and later ones leave it out. The notice labels
  this list `work files marked done`. Use [work delivery evidence](commands.md#delivery-evidence)
  to verify the revision that shipped each item.
- An imported legacy `complete` line (type `complete`, kind `runner`, status `ok`) is that sha's
  COMPLETE, with its own detail and `work`, and sends no separate event message.
- A COMPLETE already delivered under 1.x, an imported legacy message to the recipient that names
  the commit and `COMPLETE`, is recorded with that message's ID and no new message.

### Cursor

`bus/events.cursor` is written atomically after every commit:

```json
{
  "schema": 1,
  "file": "events.jsonl",
  "offset": 0,
  "lines": 0,
  "lastId": null,
  "firstId": null,
  "inode": 0,
  "dev": 0,
  "at": "ISO"
}
```

`offset` and `lines` are what ingest has committed of the live file; `lastId` is the last consumed
line's id (null when it was malformed); `firstId` is the id of the live file's first line, and
`inode` and `dev` its identity. The runner computes `drained` (offset equals size, no rotated
files, no torn line) from it without reading the store.

Ingest opens the live file before listing rotated files, so a rotation in between is read once,
through the open descriptor. It then resumes:

1. In the live file at `offset` when its first line's id equals `firstId`. A file whose first line
   is absent, torn or malformed has no first id: a cursor whose `firstId` is null matches only a
   live file that also has none and the same inode and dev.
2. Otherwise in the rotated file whose first line id equals `firstId`, finished from `offset`,
   then the newer rotated files and the live file from 0.
3. Otherwise every rotated file and the live file from 0, which the unique key makes safe.

### Result

`events ingest` prints one line with the seam keys and the ingest counts, and the same exit
codes (0 for every typed result, 2 for a usage error, 1 for an internal failure):

```json
{
  "schema": 1,
  "kind": "events-ingest",
  "appId": "dashboard",
  "status": "delivered",
  "reason": null,
  "detail": "TEXT",
  "delivered": 3,
  "held": 0,
  "ingested": 4,
  "quarantined": 1,
  "completed": 1,
  "cli": { "version": "2.0.0", "distSha256": "HEX" }
}
```

- `delivered`: valid lines this call committed; lines already stored are not counted.
- `held`: 1 when an unterminated last line awaits its terminator, else 0.
- `ingested`: complete lines the cursor moved past, whether committed, already stored or
  quarantined. `quarantined`: malformed lines; `completed`: COMPLETE messages stored.
- `status` is `delivered` when `delivered` is above 0; else `deferred` with `in-flight` while a
  torn last line is held; else `skipped` with `no-events`. Lock contention is `deferred` with
  `recipient-busy`; an unreadable cursor is `deferred` with `outbox-unreadable`; a
  `reports.recipient` that does not resolve is `deferred` with `recipient-unavailable`. None of
  these consumes anything.

## Work records

Approval, owner, scope, criteria and decisions stay in `docs/work/<id>.md` on the repository's
`main`; the store holds each item's live progress, keyed by (repository, work ID). The repository
is the registered repository that holds `--repository-root` or `--root` (default: the working directory), named as
[`status`](commands.md#status) names it: the game or kit ID, `game-coordinator`, or the directory
name. The coordinator comes from `--coordinator-root`, else `COORDINATION_KIT_ROOT`, else `DELIVERY_KIT_ROOT`
(`coordinator-unset` otherwise).

The owner of an item is its front-matter `owner`, which must be one of the repository's roles;
else the repository's only role; else, in a game, the role named by the item's `design` area
(`<game>/<area>`), then the game's Tech role. Ordinary writes use that owner
for attribution (`owner-unresolved` when no owner applies). An explicit
native or worker claim must match the owner. The work file is read from the
local `refs/heads/main` (`work-file-missing` when absent).

| Verb                                                                           | Event            | Rule                                                                                                                                                          |
| ------------------------------------------------------------------------------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `work start ID [--parent REPOSITORY:WORK_ID] [--dispatch SESSION_OR_CHECKOUT]` | `work.started`   | `status: approved` on `main` (`work-not-approved`), no open hold covers the item (`work-held`). A repeat is a duplicate; another parent is `parent-conflict`. |
| `work evidence ID --stage STAGE --sha SHA [--ref REF]`                         | `work.evidence`  | `approved` or `done` on `main`. The same stage, commit and reference record once. Allowed after finish, since acceptance stages continue.                     |
| `work block ID --reason TEXT [--owner ROLE]`                                   | `work.blocked`   | Not finished. `--owner` names the registered role that can clear it. The same open block again is a duplicate.                                                |
| `work unblock ID`                                                              | `work.unblocked` | Clears the open block; none open is a duplicate.                                                                                                              |
| `work ready ID`                                                                | `work.ready`     | Started (`work-not-started`), not blocked (`work-blocked`), not finished.                                                                                     |
| `work finish ID`                                                               | `work.finished`  | Closes approved work once shipment is verified when required. See [finish](#finish).                                                                          |

Stages are `implemented`, `merged`, `verified`, `published` and `deployed`; a SHA is 7 to 64
lower-case hex digits (upper case is folded). Reasons and references are one line of at most
2000 (references 512) characters and are refused when secret-shaped (`secret-shaped-text`).

`--parent` links a cross-role child request to its parent item in another repository, which must
be registered (`repository-unregistered`) and hold the parent's work file on its `main`
(`parent-missing`). The child stays owned by its own role.

A new block with a named role addresses a notice to the role that can clear it. A child becoming
ready addresses its approved parent work's registered owner. The transition and its notice commit
together. Its [guarded wake](#wakes) uses the existing inbox and coalesces with an outstanding
notice. The message carries a work reference so the recipient can read the current record for
details. An unchanged transition writes nothing. A notice whose action has ended stays readable
in the inbox, and wake planning skips it.

### Finish

`work finish` records approved work as done. Existing terminal work files
retain their declared outcome. For an app, kit or item
with a shipment boundary, a fresh `done` finish checks the same shipment evidence
as `status`. Missing evidence returns `work-shipment-unverified` and records no
finish. Add the evidence and retry. Follow
[close on shipment](work-files.md#close-on-shipment) for done work. A `superseded` item finishes only when a
work file on the repository's `main` names it in `supersedes` (one ID or a list);
`successor-missing` refuses it otherwise. The `work.finished` payload is
`{repository, id, owner}` for `done`, adds `status` for `cancelled`, and adds `status` and
`successors` (the superseding IDs in ID order) for `superseded`. A payload without `status` reads
as `done`. Compaction never reduces work events, so the extra fields replay and rebuild like the
rest of the payload. A finished record leaves the review's ready handoffs and the open items of
[`status`](commands.md#status), whatever its status.

A record's `state` is `finished`, else `blocked`, else `ready`, else `started`, else `recorded` (a
record made only by evidence or import). A finished record carries `finishedStatus` (`done`,
`superseded` or `cancelled`; null until finished) and `successors` (empty unless superseded).
`work show ID` prints the owner, the work file's status and title, the record (with its evidence,
retained items, parent and children) or null, and the holds covering the item. `work history ID`
prints the item's work events in order.

A verified workspace checkout rebind joins work under the previous and current
repository names. Find and show report one item, including child links under
either name. For a parent with no record, the view lists those links as
top-level `children`. History preserves the original event references. If both names
already have records, the view reports `repositoryContinuity.conflict` and
retains both original records. Ordinary mutations return `work-repository-conflict`.
With one existing record, writes and message transfer checks use its stored
key. A previous name used by another repository in the workspace inventory is
ineligible for continuity projection.

The owner can run `work finish ID --previous-repository REPOSITORY` with the
exact previous name from the verified rebind. The file on `main` must be
`done`. Both records must have owner-attributed starts, agree on parent and
readiness, and have no block, covering hold or pending dependency. The
journal commits both `work.finished` events in one batch with reciprocal
`pairedRepository` fields. Find and show retain both records, their evidence
and children, and display the completed pair. An exact retry appends nothing.
Independently finished records remain a conflict. Older readers can replay
the individual finishes and may still display a repository conflict.

### Hold seam

`work start` and `work show` ask a `HoldLookup` port for the active holds covering the item. The
default, `storeHolds`, reads the [hold records](#holds): a `work:` hold that names the item, a
`role` hold whose owner is the item's owner, and an `app:` hold whose app is the item's
repository. Historical `game:` holds still cover the same repository. It also covers items under an exact [user policy hold](#user-policy-holds).
`store import --approval-ledger` records each ledger hold as one `hold.imported`
event, which the hold projection applies:

```json
{
  "id": "approval-ledger:<ledger hold ID>",
  "owner": "ROLE or null",
  "reason": "TEXT",
  "state": "the ledger's hold state, such as preserved or released, or null",
  "work": [{ "repository": "R", "id": "W" }],
  "entries": ["<ledger entry ID>"],
  "source": "approval-ledger"
}
```

The event key is `hold.imported:approval-ledger:<first 32 hex of sha256(ledger hold ID)>`. An owner
of null means the ledger names no registered owner: no caller can release the hold through the
fence, so game-coordinator surfaces it to the user.

An imported hold keeps its recorded owner and the work items it names, and its scope reads
`work:<repository>:<id>[,...]`. A ledger state that is null or open projects as `active`; a closed
one (`answered`, `cancelled`, `cleared`, `closed`, `released` or `superseded`) projects as
`released` with no release time, as history. Import never releases a hold; only its owner's
`hold release` does.

## Decision graph

Nodes are work items (`work:<repository>:<id>`), decisions (`decision:<repository>:<id>/D<n>`),
questions (`question:<id>`), roles (`role:<name>`) and commits (`commit:<sha>`). Edges:

| Edge         | From and to                        | Source                                                                       |
| ------------ | ---------------------------------- | ---------------------------------------------------------------------------- |
| `decides`    | decision to work                   | A [decision line](work-files.md#decision-lines), or a store decision record. |
| `answers`    | decision to question               | The line's `answers`, or the record's `question`.                            |
| `owned-by`   | work, or question, to role         | The item's [owner](#work-records); a store work or question record.          |
| `supersedes` | decision to decision, work to work | The line's or record's `supersedes`; front matter `supersedes`.              |
| `related`    | work to work                       | Front matter `related`.                                                      |
| `implements` | commit to work, with the stage     | `work evidence`.                                                             |
| `parent`     | child work to parent work          | `work start --parent`.                                                       |

Git is the durable copy: the work files on each registered repository's `main` (one `git log` per
repository). The store adds work records, the decision records through `listDecisions` and the
questions through `listQuestions` ([questions, holds and decisions](#questions-holds-and-decisions));
a work-file line wins over a store record of the same decision. A bare work ID resolves within its own repository first, else to the
one repository that holds it.

- `graph [--work [REPOSITORY:]ID] [--depth N] [--format json|dot]` prints every node and edge, or
  the nodes within `--depth` edges (default 2, either direction) of one item, as JSON or Graphviz
  DOT. `work-unknown` and `work-ambiguous` refuse an ID.
- `graph why --decision [REPOSITORY:]WORK_ID/Dn` prints the decision, the older decisions it
  supersedes and the newer ones that supersede it (nearest first), each with its work item's
  approval reference, and `current`, the newest of the chain.

Both commands return schema 2 JSON and read Git and the selected store on every invocation.
`unavailable` lists repositories whose work files could not be read.

## Approval-ledger import

`store import --approval-ledger FILE` maps each entry of the frozen approval ledger
(`schemaVersion: 1`, `entries` as a list or keyed object, `independentHolds`) to a work item.
`--dry-run` takes no caller and writes nothing (it reads the store when one exists, else uses an
in-memory one). A real import records everything in one transaction,
and repeats as a no-op.

| Ledger                                                     | Imported as                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Entry                                                      | The work item in the repository of its `owner` (a role name, or an object with a `role`) whose ID is the entry's `work` (or `workId`), its ID or its leading work ID (`mapped-id`), else whose title equals its `title` or `behavior`, ignoring case and a trailing full stop (`mapped-title`). |
| `implementationSha`, `mainSha`, `deployedSha`              | `work evidence` at `implemented`, `merged` and `deployed`, with the reference `approval-ledger:<entry>`.                                                                                                                                                                                        |
| `stage` `verified`, `published`, `deployed` with `mainSha` | `verified` (and, for `published`, `published`) at `mainSha`, once per `interactionProof` item: the item as one line, or `approval-ledger:<entry>/interactionProof/<n>` when longer than 512 characters or secret-shaped.                                                                        |
| `unresolved` item                                          | A `work.retained` item: its text (or `gap`, `description`, ...), its owner (`owner` or `requiredOwner` when registered, else the entry owner) and next boundary (`nextBoundary`, `next` or `nextAction`, else `next scheduled review`).                                                         |
| `independentHolds`                                         | One [`hold.imported`](#hold-seam) per hold, top level or inline in an entry, owned by its recorded owner, with its ledger `state` and its `behavior` or `reason` as the reason, covering the work items of the entries that name it. Never released by import.                                  |

Outcomes per entry: `mapped-id`, `mapped-title`, `no-work-file`, `ambiguous` (several titles),
`owner-unregistered`, `repository-unavailable` and `invalid`; they sum to `entries`. Import never
creates a work file: `stubs` lists the unmapped entries per owner and repository for the owners to
stub, and their evidence and retained items are counted under `skipped`. The output also counts
inserted and unchanged events per type (`events`), SHA fields that are not object names
(`skipped.invalidSha`), and holds in total, closed, without a registered owner and covering no item.

## Library API

`@andornaut/coordination-kit/build/store` exports:

- `Store.open(clock, path)` opens a bare journal directory or a disposable `:memory:` view.
  `Store.fromEvents(clock, events)` verifies and replays a detached snapshot.
  `Store.forLayout({clock, env}, layout)`, `Store.readLayout({env},
layout)`, `storePath(layout)` and `storeRoot(layout)`. `clock` times the events a store appends;
  `env` is the environment for the Git checks of the file authority. A `readLayout` store refuses
  to time an event (`store-read-only`). The service contexts, such as `StoreServiceContext` and
  `IngestContext`, carry the same `clock` and `env`;
  `store.append({key, kind, actor, payload, at?})` returns `{event, duplicate}` and applies the
  projections; `store.transaction(body)` joins nested calls; `store.events({afterSeq, kinds})`,
  `store.head()`, `store.eventByKey(key)`, `store.verify()` and `store.rebuild()`.
- Messages: `sendMessage`, `readInbox`, `closeMessage`, `retainMessage`, `messageStatus`,
  `recipientMessages(store, role, states)`, `messageHistory` and `exportSince`. They trust their
  `Actor`; a caller that is not the CLI resolves it with `resolveCaller(registry, env, options)`
  or passes a role it owns, such as delivery-kit for a stored brief.
- Wakes: `wakeRecipient(context, role)` after a committed send, `wakeState`, `pendingWakeRoles`
  and `rearmWake(store, actor, role, reason)` for the review.
- Projections: `PROJECTIONS` and `MESSAGES_PROJECTION`. A new projection is a `Projection` with
  its index names and one applier per event kind. Appliers populate JavaScript maps.
  `rebuild` replays existing events into fresh maps.
- Requests and retirement: `importRequest`, `closeRequest`, `readRequests`, `REQUESTS_PROJECTION`,
  `storeRetire`, `readLedgerRequests`, `RETIRED_PATHS`, `READ_WITH` and `COORDINATOR_ROLE`.
- Runner events: `ingestEvents(context, game)`, `parseBusLine`, `busEventId`, `readCursor`,
  `LOG_FILE`, `CURSOR_FILE`, `QUARANTINE_FILE`, `EVENT_KINDS` and `EVENT_STATUSES`.
- Notices from the runner's role: `DELIVERY_KIT_ROLE`, `DELIVERY_KIT_ACTOR`, `derivedId`,
  `reportsRecipient` and `storeNotice`.
- Projections: `DELIVERY_PROJECTION`, `QUESTIONS_PROJECTION` and `WORK_PROJECTION` beside
  `MESSAGES_PROJECTION`.
- Questions, holds and decisions: `openQuestion`, `answerQuestion`, `cancelQuestion`,
  `listQuestions`, `setHold`, `releaseHold`, `listHolds`, `listDecisions`
  (the `DecisionRow` records `graph` and `work check --decisions` read), `storeHolds` (the
  default `HoldLookup`), `questionHoldGuard`, `publicText(hostname, value)`, `holdScope` and
  `normalizeOptions`; the work-file half `mainWorkFile`, `fileDecisionNumbers`, `decisionLine` and
  `appendDecisionLine`. Writers trust their `Actor` and refuse another owner's record.
- Sessions and handoffs: `HANDOFFS_PROJECTION`, `recordSession`, `openHandoff`, `readyHandoff`,
  `activeHandoff`, `setHandoffState`, `readHandoff`, `latestHandoff`, `openHandoffsFor`,
  `handoffHolds`, `handoffHoldId`, `HANDOFF_STATES`, `OPEN_HANDOFF_STATES` and
  `HANDOFF_TRANSITIONS`; the CLI services `storeSessionStart`, `storeHandoffOpen`,
  `storeHandoffReady`, `storeHandoffState`, `storeHandoffActive`, `storeHandoffShow` and
  `checkpointPath`.
- Work records: `startWork`, `recordEvidence`, `blockWork`, `unblockWork`, `readyWork`,
  `finishWork`, `retainWorkItem`, `readWorkRecord`, `readWorkRecords`, `workHistory`, `WORK_STAGES`,
  `WORK_KINDS`, the `HoldLookup` seam with `HoldCover`, and `importedHolds`, which reads the imported events
  alone. They trust their `Actor`;
  the owner check is the CLI's.
- The CLI services `storeSend`, `storeInbox`, `storeDone`, `storeRetain`, `storeStatus`,
  `storeHistory`, `storeExport`, `storeRebuild`, `storeQuestionOpen`,
  `storeQuestionAnswer`, `storeQuestionCancel`, `storeQuestionList`, `storeHoldSet`,
  `storeHoldRelease`, `storeHoldList` and `storeDecisionList`, and `StoreError` with its `code`.

The stored review brief (`storeReview`, `showBrief`, `composeBrief`) and the coordination event
port (`coordinationEmit`) are in `@andornaut/coordination-kit/build/review`.

## Requests

`store retire --apply` imports each request of the retired request ledger that is not closed
(`completed`, `cancelled` or `superseded`) as one `request.imported` event with the key
`request.imported:<id>`:

```json
{
  "id": "R",
  "owner": "ROLE",
  "kind": "request",
  "summary": "TEXT",
  "state": "open",
  "question": "pending",
  "source": { "origin": "owner-attested", "reference": "TEXT" },
  "work": ["ck-0017"],
  "reason": "TEXT or null",
  "requiredOwner": "ROLE or null",
  "updatedAt": "ISO"
}
```

`owner` is the ledger assignment's role, else the request's creator. `work` lists the request's
own ID and its target IDs that have the work-ID shape (`<prefix>-<4 digits>`). `status` lists an
open imported request as a `requested` item of its owner's repository until a work file names it
or its owner closes it, and as one of the `requests` of each work item it names.

`request close R --reason TEXT [--work W]` records `request.closed`; only the owner's
binding can (`not-owner`). `--work` names the work item that now carries the request, which then
lists it with state `closed`. The same close again is a no-op (`duplicate: true`); another
reason or work is `already-closed`. Reasons are one line of at most 1000 characters with no
secret shape.

An exact message source uses a bare canonical UUID, `message:ID` or `msg:ID`. If the closing
owner sent or received that message and its body is intact, the close records the original ID,
sequence and body digest in `sourceMessage`. The immutable source reference still points to
the original.
Closed-history compaction verifies this identity and the original body against an independent
restore before it can let the active body expire. The activation receipt retains the archive
and selection digests. Open requests, questions and other operational uses continue to
protect originals.

## Retirement

`store retire` previews the import and archival of frozen protocol state.

- The default preview and explicit `--dry-run` take no caller and read the existing store without writing.

It reads the frozen request ledger from `<stateRoot>/accounting/checkpoint.json`, which must be
intact and cover every journal event (`ledger-checkpoint-stale`), and counts the pending intake
offers under `accounting/intake/`, which are dropped. An apply then:

1. archives `roles/`, `accounting/`, `transport/`, `locks/`, `migration/`, `migration-plan.json`
   and the coordinator's `var/work-protocol-fence.json`, whichever exist, as one tar.gz written by
   the system `tar` to `<stateRoot>/archive/phase4-<UTC date>.tar.gz` (state-root members by
   their relative path, the fence as `var/work-protocol-fence.json`);
2. writes the manifest beside it, `phase4-<UTC date>.json`: `{schema, kind: "phase4-archive",
archive: {name, sha256, bytes}, paths: [{path, files, bytes}], readWith, stateRoot,
createdAt}`, where `readWith` names the coordination-kit 2.1.2 release to read it with;
3. records every `request.imported` event and one `store.retired` event (key
   `store.retired:phase4`, whose payload is the printed result) in one transaction.

It never deletes or changes an original; deleting them needs separate user approval. A repeated
`--apply`, or a dry run after it, prints the recorded result with `duplicate: true` and writes
nothing. Output, one JSON object:

```text
schema        1
kind          store-retire
dryRun        true | false
applied       true once store.retired is recorded
duplicate     true when an earlier apply recorded it
stateRoot     the resolved state root
paths         [{path, present, files, bytes}]
requests      {ledger, closed, imported, alreadyImported, unowned: [ID], byState: {STATE: N}}
intakeOffers  {dropped}
archive       {path, manifest, sha256, bytes}   (sha256 and bytes null on a dry run)
```

`unowned` lists imported requests whose owner is not a registered role, which no binding can
close.
