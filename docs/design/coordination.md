# Coordination

Coordination Kit owns apps and roles, session identity, messaging, work records and candidate
review. The [architecture](architecture.md#model) defines apps, roles and addresses. The default
role of the app at `.` receives the store's
[reports](../reference/configuration.md#wake-failure-reports).

Identity comes only from the calling session's registry binding. A plain shell is the operator,
recorded as `coordination-kit/operator`, and may act on any record. Coordination Kit writes its
own reports as `coordination-kit/watchdog`. `msg send --from` is the one place a caller names its
sender, so a runner without a session can send as its own address: a configured role, or any other
well-formed address, recorded as a declared sender.

Instructions, the Markdown that describes a role's responsibilities, sit in an instructions root:
an app's own `instructionsRoot`, else the top-level one, else `docs/roles`. Each declared role has
its own instructions named after the role, and optional app instructions named after the app
apply to every role of the app. Coordination Kit reports the paths and checks that declared roles
have their instructions but never reads them, so their form stays with the tools that use them.
See [instructions](../reference/configuration.md#instructions).

`check` applies the work-file and documentation conventions to every configured app. `work list`
reads every app's work files at its local default branch, with no history walk, and derives one
milestone per item from front matter and store records. It lists the open items, and with `--state closed` the closed history; `work show`
prints one item's store record. `status` reads only the store: the pending questions, unread
messages, active holds and stale channel servers that need attention.

Reference: [work files](../reference/work-files.md),
[work list](../reference/commands.md#work-list), [status](../reference/commands.md#status).

## Work items

| ID      | Title                                                                           | Link                                                                                       |
| ------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| ck-0001 | Extract the coordination kit from delivery-kit                                  | [ck-0001.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0001.md) |
| ck-0010 | Validate only the configuration sections this kit reads                         | [ck-0010.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0010.md) |
| ck-0028 | Document workspace layout and coordinator setup                                 | [ck-0028.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0028.md) |
| ck-0029 | Recover Codex questions and surface guarded messages                            | [ck-0029.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0029.md) |
| ck-0030 | Apply the container memory ceiling to kit launchers                             | [ck-0030.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0030.md) |
| ck-0031 | Escalate blocked inbox delivery to the coordinator                              | [ck-0031.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0031.md) |
| ck-0032 | Simplify the command and operator workflows                                     | [ck-0032.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0032.md) |
| ck-0033 | Keep one outstanding notice per active recipient                                | [ck-0033.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0033.md) |
| ck-0034 | Accept the legacy reports project field as optional                             | [ck-0034.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0034.md) |
| ck-0035 | Plan and qualify filesystem history compaction                                  | [ck-0035.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0035.md) |
| ck-0036 | Release collected accepted notices beyond native history                        | [ck-0036.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0036.md) |
| ck-0037 | Recognize complete replies to multi-question Codex prompts                      | [ck-0037.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0037.md) |
| ck-0038 | Diagnose owner clearance failures for idle recipients                           | [ck-0038.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0038.md) |
| ck-0039 | Hold the journal head for manual compaction approval                            | [ck-0039.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0039.md) |
| ck-0040 | Open the current journal for a scheduled review write                           | [ck-0040.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0040.md) |
| ck-0041 | Extend manual compaction to the selected generation                             | [ck-0041.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0041.md) |
| ck-0042 | Diagnose and prevent incomplete decision marker writes                          | [ck-0042.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0042.md) |
| ck-0044 | Own questions by role on both harnesses                                         | [ck-0044.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0044.md) |
| ck-0052 | Remove question attach and reask                                                | [ck-0052.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0052.md) |
| ck-0053 | Remove question reconcile                                                       | [ck-0053.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0053.md) |
| ck-0068 | Normalize app coordination and explicit role permissions                        | [ck-0068.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0068.md) |
| ck-0071 | Review and improve CLI ergonomics                                               | [ck-0071.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0071.md) |
| ck-0074 | Find assigned work by description                                               | [ck-0074.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0074.md) |
| ck-0077 | Audit CLI flags and default unambiguous choices                                 | [ck-0077.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0077.md) |
| ck-0078 | Qualify the approved batch of closed message bodies                             | [ck-0078.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0078.md) |
| ck-0081 | Put a verification plan in approved work items                                  | [ck-0081.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0081.md) |
| ck-0083 | Remove SQLite and add shared GitHub task storage                                | [ck-0083.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0083.md) |
| ck-0084 | Remove legacy game aliases from Coordination Kit                                | [ck-0084.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0084.md) |
| ck-0085 | Unify Coordination Kit workspace paths                                          | [ck-0085.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0085.md) |
| ck-0086 | Correct stale paths after the Coordination Kit 9 migration                      | [ck-0086.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0086.md) |
| ck-0088 | Release the writer reservation while prune approval is pending                  | [ck-0088.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0088.md) |
| ck-0089 | Record a question answer before its work item exists                            | [ck-0089.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0089.md) |
| ck-0090 | Classify message links and closes in the prune planner                          | [ck-0090.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0090.md) |
| ck-0091 | Activate a prune while writers keep writing                                     | [ck-0091.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0091.md) |
| ck-0092 | Prune closed history on a standing policy approval                              | [ck-0092.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0092.md) |
| ck-0093 | Prune approved superseded imports with legacy worker targets                    | [ck-0093.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0093.md) |
| ck-0094 | Prune approved legacy imports flagged by the complete token                     | [ck-0094.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0094.md) |
| ck-0095 | Prune exact legacy bodies referenced by closed requests                         | [ck-0095.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0095.md) |
| ck-0096 | Keep durable sources for closed requests and runner notices                     | [ck-0096.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0096.md) |
| ck-0100 | Keep archived history from seeding body retention                               | [ck-0100.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0100.md) |
| ck-0102 | Expire closed message bodies after their last use                               | [ck-0102.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0102.md) |
| ck-0103 | Use recorded sender verification for handled body retention                     | [ck-0103.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0103.md) |
| ck-0104 | Preview standing message retention without a restore                            | [ck-0104.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0104.md) |
| ck-0105 | Qualify one attested legacy message duplicate                                   | [ck-0105.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0105.md) |
| ck-0106 | Archive an exact cohort of legacy message bodies                                | [ck-0106.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0106.md) |
| ck-0107 | Qualify historical worker routes for legacy archival                            | [ck-0107.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0107.md) |
| ck-0108 | Verify historical review open-list references for archival                      | [ck-0108.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0108.md) |
| ck-0109 | Verify terminal message declines for archival                                   | [ck-0109.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0109.md) |
| ck-0110 | Recognize durable question answers in message retention                         | [ck-0110.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0110.md) |
| ck-0111 | Verify exact completed-work citations for message archives                      | [ck-0111.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0111.md) |
| ck-0112 | Transfer unresolved messages to canonical work                                  | [ck-0112.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0112.md) |
| ck-0113 | Preserve collection and overdue routing across history reset                    | [ck-0113.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0113.md) |
| ck-0114 | Write and verify a forward-only message history reset                           | [ck-0114.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0114.md) |
| ck-0115 | Prune closed message history without a backup                                   | [ck-0115.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0115.md) |
| ck-0116 | Separate journal reads, restore selection and pruning                           | [ck-0116.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0116.md) |
| ck-0117 | Track scratch ownership in the work lifecycle                                   | [ck-0117.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0117.md) |
| ck-0118 | Retain package inspection evidence by reference                                 | [ck-0118.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0118.md) |
| ck-0119 | Pilot journal references for scheduled review results                           | [ck-0119.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0119.md) |
| ck-0120 | Use journal-backed review receipts by default                                   | [ck-0120.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0120.md) |
| ck-0121 | Retire verified old projections toward a storage target                         | [ck-0121.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0121.md) |
| ck-0122 | Retire exact Codex wake receipts using journal proof                            | [ck-0122.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0122.md) |
| ck-0123 | Retire generated evidence after shipment                                        | [ck-0123.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0123.md) |
| ck-0131 | Clarify the COMPLETE notice work list                                           | [ck-0131.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0131.md) |
| ck-0132 | Clarify status, wake notices, and check inputs                                  | [ck-0132.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0132.md) |
| ck-0135 | Name the Cloudflare deploy mode without the CLI                                 | [ck-0135.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0135.md) |
| ck-0136 | Retire one closed body cited by retained work                                   | [ck-0136.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0136.md) |
| ck-0138 | Remove unnecessary internal interfaces                                          | [ck-0138.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0138.md) |
| ck-0139 | Repeat the internal interface audit to convergence                              | [ck-0139.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0139.md) |
| ck-0141 | Clarify role transitions in the standalone walkthrough                          | [ck-0141.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0141.md) |
| ck-0142 | Add a participant entry point and guide to coordination state                   | [ck-0142.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0142.md) |
| ck-0143 | Demonstrate shared workspace setup and collaboration                            | [ck-0143.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0143.md) |
| ck-0144 | Scaffold standalone setup and write task files                                  | [ck-0144.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0144.md) |
| ck-0146 | Keep routine lifecycle operation quiet                                          | [ck-0146.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0146.md) |
| ck-0150 | Support one-shot reviews with reports-only configuration                        | [ck-0150.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0150.md) |
| ck-0154 | Make standalone coordination independent of Delivery Kit                        | [ck-0154.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0154.md) |
| ck-0155 | Decouple the Delivery Kit package from Coordination Kit                         | [ck-0155.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0155.md) |
| ck-0165 | Add coordinated delivery to an existing standalone project                      | [ck-0165.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0165.md) |
| ck-0168 | Keep runner start identity out of notices                                       | [ck-0168.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0168.md) |
| ck-0171 | Fence workspace wakes during graceful stop                                      | [ck-0171.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0171.md) |
| ck-0172 | Align documentation across the kits                                             | [ck-0172.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0172.md) |
| ck-0173 | Keep routine delivery outcomes in status                                        | [ck-0173.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0173.md) |
| ck-0174 | Synchronize the work journal through Git                                        | [ck-0174.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0174.md) |
| ck-0175 | Fix common Git work sync recovery paths                                         | [ck-0175.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0175.md) |
| ck-0176 | Publish the Git work journal release                                            | [ck-0176.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0176.md) |
| ck-0177 | Clarify the canonical setup and Git sync entry point                            | [ck-0177.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0177.md) |
| ck-0178 | Sync completed work across repository renames                                   | [ck-0178.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0178.md) |
| ck-0179 | Keep local task evidence out of Git sync                                        | [ck-0179.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0179.md) |
| ck-0180 | Recover an archived standalone Codex binding                                    | [ck-0180.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0180.md) |
| ck-0181 | Adopt canonical app and role metadata                                           | [ck-0181.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0181.md) |
| ck-0184 | Address apps and roles, identify sessions and simplify the command tree         | [ck-0184.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0184.md) |
| ck-0185 | Record a new role's linked worktree on its first join                           | [ck-0185.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0185.md) |
| ck-0186 | Apply the CK 20.1 review fixes                                                  | [ck-0186.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0186.md) |
| ck-0188 | Remove the prune machinery written for approval waits                           | [ck-0188.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0188.md) |
| ck-0192 | Resolve role brief files                                                        | [ck-0192.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0192.md) |
| ck-0194 | Match the host name as a whole word                                             | [ck-0194.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0194.md) |
| ck-0195 | Resolve briefs from an app or top-level brief root                              | [ck-0195.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0195.md) |
| ck-0198 | Prune the store in one locked pass without a preview                            | [ck-0198.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0198.md) |
| ck-0200 | Report the cause of status, wake and configuration errors                       | [ck-0200.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0200.md) |
| ck-0201 | Verify store history once per open                                              | [ck-0201.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0201.md) |
| ck-0203 | Report only store state in status and list work in work list                    | [ck-0203.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0203.md) |
| ck-0204 | Check store companion files with one hash each                                  | [ck-0204.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0204.md) |
| ck-0205 | Move harness lineage parsing to the adapters                                    | [ck-0205.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0205.md) |
| ck-0208 | Audit the test suite                                                            | [ck-0208.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0208.md) |
| ck-0209 | Apply the test audit follow-ups                                                 | [ck-0209.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0209.md) |
| ck-0212 | Coordination Kit 21 configuration: instructions, one remote, no deprecated keys | [ck-0212.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0212.md) |
| ck-0217 | Share one CLI grammar, options and error format                                 | [ck-0217.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0217.md) |
| ck-0218 | Report problems and warnings in one shape                                       | [ck-0218.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0218.md) |
| ck-0219 | Rename commands to the shared grammar                                           | [ck-0219.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0219.md) |
| ck-0221 | Simplify the store                                                              | [ck-0221.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0221.md) |
| ck-0223 | Remove install, overwrite managed skills and retire checkpoints                 | [ck-0223.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0223.md) |
| ck-0225 | Install managed skills in .agents/skills                                        | [ck-0225.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0225.md) |
| ck-0226 | Link the project skill folder                                                   | [ck-0226.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0226.md) |
| ck-0227 | Refuse a wrong skill layout in role join                                        | [ck-0227.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0227.md) |
| ck-0228 | Remove the empty retained list                                                  | [ck-0228.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0228.md) |
| ck-0229 | Fix the work-sync dogfood findings                                              | [ck-0229.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0229.md) |
| ck-0230 | Follow a restarted work journal                                                 | [ck-0230.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0230.md) |
| ck-0231 | Make work sync opt-in                                                           | [ck-0231.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0231.md) |
| ck-0232 | Remove legacy compatibility code                                                | [ck-0232.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0232.md) |
| ck-0233 | Boolean settings default to false                                               | [ck-0233.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0233.md) |
| ck-0234 | Boolean defaults are false in code                                              | [ck-0234.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0234.md) |
