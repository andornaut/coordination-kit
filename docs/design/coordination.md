# Coordination

Coordination Kit owns role identity, messaging, work records, harness adapters and reviews.
A standalone repository can log work against its own Git checks, use its existing deployment
process and run reviews through a direct Coordination Kit route. The caller supplies the review
slot. The kit records the brief, guarded wakes and receipt.

Delivery Kit owns delivery configuration, checks, deployment, runner state and its event
stream. It owns the optional adapter for one-app projects that use both kits. App Coordinator
owns the adapter for shared workspaces and supplies app mappings, routing and schedules.
Project maintainers own configuration and pins.

Coordination Kit owns the public contracts those callers use, including review delivery
and event ingest through the workspace-installed CLI. The
[runner event seam](../reference/store.md#runner-events) defines accepted events and the read
cursor. Each kit supports standalone installation.

`work check` and `work report` apply the work-file convention to any repository's docs and join
its milestones with live protocol state. `status` reads every registered repository through local
Git refs only and derives one status per item from front matter, protocol and ledger state, the
landing commit on `main`, and shipment evidence when available. Shipment evidence can be
a runner completion, a deployed revision or a release tag.

Reference: [review](../reference/review.md#scheduled-review-seam), [libraries](../reference/libraries.md),
[work files](../reference/work-files.md), [status](../reference/commands.md#status), [upgrading](../guides/upgrading.md).

## Forward-only message generation

Adopt the atomic transfer and overdue routing lifecycle before preparing a
history reset. Capture a drained journal head and registry revision, and
restore a separate copy of the journal, its companions and the external
runner and review cursors. Bind the exact preservation and retirement
inventories to the restore digest. Refuse any changed head or registry when
the operator activates that receipt.

Use a new checkpoint format with a reset boundary. Retain sequence and hash
positions and event keys needed by live lookups and idempotency. Keep exact
work, requests, pending questions, decisions, holds, review and runner
cursors, and completion and current escalation keys. Preserve full bodies for
unresolved or unconfirmed originals and any other messages whose bodies
remain sole evidence after owner triage. Replay terminal originals that are
still addressed by ID using their minimal resolution, owner, disposition,
successor and required deduplication facts. Qualify obsolete transport-only
events as tombstones where no current reader needs their payload. Retired
body reads must report retirement once archive recovery is unavailable.
Carry the latest historical overdue routing key for each original that is
still open in the reset projection even when its earlier notice, wake or full review record
is retired.

Reuse the writer reservation, staged checkpoint, prior writer fence and
atomic selector. The new generation must open and accept new writes with
all allowlisted history absent. Keep the retired writer fence so a writer
opened before the selector cannot append to the retired path. Only the
operator deletes exact paths after restart and parity checks. A verified
pre-boundary restore and active companion files are the rollback copy until
the first new-generation write. After that write, recover and retry on the
new generation. Never rewind accepted writes.

Qualify a before-and-after inventory, all durable state and active delivery
proofs, old notice and completion retries, a fresh open-message
transfer, and subsequent ordinary compaction. Interrupt at reservation,
staging, fencing, selection, first write and partial physical retirement.
Verify stale writers refuse, the same receipt resumes, and missing or
changed paths fail closed. Treat the read-only candidate inventory as an
input to this check. Preparation and deletion need separate receipts.

## Work items

| ID      | Title                                                          | Link                                                                                       |
| ------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| ck-0001 | Extract the coordination kit from delivery-kit                 | [ck-0001.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0001.md) |
| ck-0010 | Validate only the configuration sections this kit reads        | [ck-0010.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0010.md) |
| ck-0028 | Document workspace layout and coordinator setup                | [ck-0028.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0028.md) |
| ck-0029 | Recover Codex questions and surface guarded messages           | [ck-0029.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0029.md) |
| ck-0030 | Apply the container memory ceiling to kit launchers            | [ck-0030.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0030.md) |
| ck-0031 | Escalate blocked inbox delivery to the coordinator             | [ck-0031.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0031.md) |
| ck-0032 | Simplify the command and operator workflows                    | [ck-0032.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0032.md) |
| ck-0033 | Keep one outstanding notice per active recipient               | [ck-0033.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0033.md) |
| ck-0034 | Accept the legacy reports project field as optional            | [ck-0034.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0034.md) |
| ck-0035 | Plan and qualify filesystem history compaction                 | [ck-0035.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0035.md) |
| ck-0036 | Release collected accepted notices beyond native history       | [ck-0036.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0036.md) |
| ck-0037 | Recognize complete replies to multi-question Codex prompts     | [ck-0037.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0037.md) |
| ck-0038 | Diagnose owner clearance failures for idle recipients          | [ck-0038.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0038.md) |
| ck-0039 | Hold the journal head for manual compaction approval           | [ck-0039.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0039.md) |
| ck-0040 | Open the current journal for a scheduled review write          | [ck-0040.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0040.md) |
| ck-0041 | Extend manual compaction to the selected generation            | [ck-0041.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0041.md) |
| ck-0042 | Diagnose and prevent incomplete decision marker writes         | [ck-0042.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0042.md) |
| ck-0044 | Own questions by role on both harnesses                        | [ck-0044.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0044.md) |
| ck-0052 | Remove question attach and reask                               | [ck-0052.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0052.md) |
| ck-0053 | Remove question reconcile                                      | [ck-0053.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0053.md) |
| ck-0068 | Normalize app coordination and explicit role permissions       | [ck-0068.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0068.md) |
| ck-0071 | Review and improve CLI ergonomics                              | [ck-0071.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0071.md) |
| ck-0074 | Find assigned work by description                              | [ck-0074.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0074.md) |
| ck-0077 | Audit CLI flags and default unambiguous choices                | [ck-0077.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0077.md) |
| ck-0078 | Qualify the approved batch of closed message bodies            | [ck-0078.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0078.md) |
| ck-0081 | Put a verification plan in approved work items                 | [ck-0081.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0081.md) |
| ck-0083 | Remove SQLite and add shared GitHub task storage               | [ck-0083.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0083.md) |
| ck-0084 | Remove legacy game aliases from Coordination Kit               | [ck-0084.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0084.md) |
| ck-0085 | Unify Coordination Kit workspace paths                         | [ck-0085.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0085.md) |
| ck-0086 | Correct stale paths after the Coordination Kit 9 migration     | [ck-0086.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0086.md) |
| ck-0088 | Release the writer reservation while prune approval is pending | [ck-0088.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0088.md) |
| ck-0089 | Record a question answer before its work item exists           | [ck-0089.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0089.md) |
| ck-0090 | Classify message links and closes in the prune planner         | [ck-0090.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0090.md) |
| ck-0091 | Activate a prune while writers keep writing                    | [ck-0091.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0091.md) |
| ck-0092 | Prune closed history on a standing policy approval             | [ck-0092.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0092.md) |
| ck-0093 | Prune approved superseded imports with legacy worker targets   | [ck-0093.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0093.md) |
| ck-0094 | Prune approved legacy imports flagged by the complete token    | [ck-0094.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0094.md) |
| ck-0095 | Prune exact legacy bodies referenced by closed requests        | [ck-0095.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0095.md) |
| ck-0096 | Keep durable sources for closed requests and runner notices    | [ck-0096.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0096.md) |
| ck-0100 | Keep archived history from seeding body retention              | [ck-0100.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0100.md) |
| ck-0102 | Expire closed message bodies after their last use              | [ck-0102.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0102.md) |
| ck-0103 | Use recorded sender verification for handled body retention    | [ck-0103.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0103.md) |
| ck-0104 | Preview standing message retention without a restore           | [ck-0104.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0104.md) |
| ck-0105 | Qualify one attested legacy message duplicate                  | [ck-0105.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0105.md) |
| ck-0106 | Archive an exact cohort of legacy message bodies               | [ck-0106.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0106.md) |
| ck-0107 | Qualify historical worker routes for legacy archival           | [ck-0107.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0107.md) |
| ck-0108 | Verify historical review open-list references for archival     | [ck-0108.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0108.md) |
| ck-0109 | Verify terminal message declines for archival                  | [ck-0109.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0109.md) |
| ck-0110 | Recognize durable question answers in message retention        | [ck-0110.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0110.md) |
| ck-0111 | Verify exact completed-work citations for message archives     | [ck-0111.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0111.md) |
| ck-0112 | Transfer unresolved messages to canonical work                 | [ck-0112.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0112.md) |
| ck-0113 | Preserve collection and overdue routing across history reset   | [ck-0113.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0113.md) |
| ck-0114 | Write and verify a forward-only message history reset          | [ck-0114.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0114.md) |
| ck-0115 | Prune closed message history without a backup                  | [ck-0115.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0115.md) |
| ck-0116 | Separate journal reads, restore selection and pruning          | [ck-0116.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0116.md) |
| ck-0117 | Track scratch ownership in the work lifecycle                  | [ck-0117.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0117.md) |
| ck-0118 | Retain package inspection evidence by reference                | [ck-0118.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0118.md) |
| ck-0119 | Pilot journal references for scheduled review results          | [ck-0119.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0119.md) |
| ck-0120 | Use journal-backed review receipts by default                  | [ck-0120.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0120.md) |
| ck-0121 | Retire verified old projections toward a storage target        | [ck-0121.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0121.md) |
| ck-0122 | Retire exact Codex wake receipts using journal proof           | [ck-0122.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0122.md) |
| ck-0123 | Retire generated evidence after shipment                       | [ck-0123.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0123.md) |
| ck-0131 | Clarify the COMPLETE notice work list                          | [ck-0131.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0131.md) |
| ck-0132 | Clarify status, wake notices, and check inputs                 | [ck-0132.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0132.md) |
| ck-0135 | Name the Cloudflare deploy mode without the CLI                | [ck-0135.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0135.md) |
| ck-0136 | Retire one closed body cited by retained work                  | [ck-0136.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0136.md) |
| ck-0138 | Remove unnecessary internal interfaces                         | [ck-0138.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0138.md) |
| ck-0139 | Repeat the internal interface audit to convergence             | [ck-0139.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0139.md) |
| ck-0141 | Clarify role transitions in the standalone walkthrough         | [ck-0141.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0141.md) |
| ck-0142 | Add a participant entry point and guide to coordination state  | [ck-0142.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0142.md) |
| ck-0143 | Demonstrate shared workspace setup and collaboration           | [ck-0143.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0143.md) |
| ck-0144 | Scaffold standalone setup and write task files                 | [ck-0144.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0144.md) |
| ck-0146 | Keep routine lifecycle operation quiet                         | [ck-0146.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0146.md) |
| ck-0150 | Support one-shot reviews with reports-only configuration       | [ck-0150.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0150.md) |
| ck-0154 | Make standalone coordination independent of Delivery Kit       | [ck-0154.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0154.md) |
| ck-0155 | Decouple the Delivery Kit package from Coordination Kit        | [ck-0155.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0155.md) |
| ck-0165 | Add coordinated delivery to an existing standalone project     | [ck-0165.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0165.md) |
| ck-0168 | Keep runner start identity out of notices                      | [ck-0168.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0168.md) |
| ck-0171 | Fence workspace wakes during graceful stop                     | [ck-0171.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0171.md) |
| ck-0172 | Align documentation across the kits                            | [ck-0172.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0172.md) |
| ck-0173 | Keep routine delivery outcomes in status                       | [ck-0173.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0173.md) |
| ck-0174 | Synchronize the work journal through Git                       | [ck-0174.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0174.md) |
| ck-0175 | Fix common Git work sync recovery paths                        | [ck-0175.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0175.md) |
| ck-0176 | Publish the Git work journal release                           | [ck-0176.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0176.md) |
| ck-0177 | Clarify the canonical setup and Git sync entry point           | [ck-0177.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0177.md) |
| ck-0178 | Sync completed work across repository renames                  | [ck-0178.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0178.md) |
| ck-0179 | Keep local task evidence out of Git sync                       | [ck-0179.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0179.md) |
| ck-0180 | Recover an archived standalone Codex binding                   | [ck-0180.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0180.md) |
| ck-0181 | Adopt canonical app and role metadata                          | [ck-0181.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0181.md) |
