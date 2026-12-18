# Messages

The store, not the native transport, holds every message. `msg send` commits the original before
anything native happens, so a lost or refused wake never loses a message, and the recipient pulls
its inbox rather than receiving a payload.

- **Wakes carry no payload.** A wake is a fixed notice that tells the recipient to collect its
  inbox, act within its existing authority and prompt only for a required user decision. It grants
  no authority and never changes message state, so wake acceptance is evidence of transport only.
- **One wake path per harness, keyed by role.** A Claude role's wake file is announced by the wake
  channel its session launched, so a wake follows a `/clear` rebind without a new configuration.
  A Codex role gets one guarded queue add on its current conversation.
- **At most one outstanding wake.** Sends coalesce behind an outstanding wake until the next inbox
  read. A guarded or failed wake leaves nothing outstanding, so the next send tries again.
- **Guards before transport.** Registry state, holds, pending questions and a workspace wake pause
  withhold a wake, so a held or waiting role is not interrupted. Repeated failed or guarded wakes
  that the recipient's own state does not explain alert the default role of the app at `.` once
  per inbox read, so a stuck role is noticed without a separate monitor or a configured
  recipient.
- **Declared senders.** A tool without a session, such as a delivery runner, names its sender
  with `--from`, configured or not. Each message records whether a session `verified` its sender
  or the sender was `declared`, so a recipient can weigh the request; work approval and owner
  acceptance still come from work and decision records.
- **Safe retries.** A send key derives the message ID, so an unattended sender can retry without
  duplicating a message. A refusal exits 3 and a transient failure 1, so a runner knows when a
  retry can help.
- **Explicit disposition.** A message stays open until its recipient closes it as handled or
  superseded, or transfers it to live work, a pending question or a successor. There is no
  deferral state: a wait belongs to the work item, question or hold it depends on. An inbox read
  prints every open message, so its output depends only on the open set.
- **No read access control.** The journal is plain files, so a CLI check would not stop a reader
  with filesystem access; filesystem access to the store is the boundary.

Reference: [messages](../reference/messages.md), [store](../reference/store.md#message-lifecycle),
[commands](../reference/commands.md#msg-send).

## Work items

| ID      | Title                                                                                   | Link                                                                                       |
| ------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| ck-0004 | Scale the message store                                                                 | [ck-0004.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0004.md) |
| ck-0005 | Retry a busy transport                                                                  | [ck-0005.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0005.md) |
| ck-0006 | Track Claude worker lineage                                                             | [ck-0006.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0006.md) |
| ck-0009 | Fix the recipient status binding conflict                                               | [ck-0009.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0009.md) |
| ck-0021 | Correct scheduled review decision and worker coverage                                   | [ck-0021.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0021.md) |
| ck-0024 | Read exact messages and clarify retention                                               | [ck-0024.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0024.md) |
| ck-0025 | Reserve review capacity for worker evidence                                             | [ck-0025.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0025.md) |
| ck-0026 | Consolidate routine departure notices                                                   | [ck-0026.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0026.md) |
| ck-0045 | One wake path that follows the role on both harnesses                                   | [ck-0045.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0045.md) |
| ck-0051 | Resolve channels across project directories and report unresolved ones                  | [ck-0051.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0051.md) |
| ck-0057 | Allow messages from unbound senders                                                     | [ck-0057.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0057.md) |
| ck-0061 | Restore bounded native worker visibility in reviews                                     | [ck-0061.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0061.md) |
| ck-0062 | Make guarded wake and owner disposition evidence actionable                             | [ck-0062.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0062.md) |
| ck-0069 | Preserve a user decision for each unverified original                                   | [ck-0069.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0069.md) |
| ck-0097 | Continue bounded native worker coverage across slots                                    | [ck-0097.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0097.md) |
| ck-0098 | Report exact question evidence during reviews                                           | [ck-0098.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0098.md) |
| ck-0133 | Qualify native review queue and question evidence                                       | [ck-0133.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0133.md) |
| ck-0134 | Route coordination notices from actionable transitions                                  | [ck-0134.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0134.md) |
| ck-0147 | Sweep guarded unread work at eligible boundaries                                        | [ck-0147.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0147.md) |
| ck-0151 | Migrate review receipts into Coordination Kit state                                     | [ck-0151.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0151.md) |
| ck-0153 | Document the one-shot review scheduler contract                                         | [ck-0153.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0153.md) |
| ck-0159 | Trust journaled messages and select routine role addresses                              | [ck-0159.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0159.md) |
| ck-0160 | Act on authorized handoffs and reconcile exact message batches                          | [ck-0160.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0160.md) |
| ck-0164 | Prioritize actionable scheduled review items                                            | [ck-0164.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0164.md) |
| ck-0189 | Store a question's work dependencies under their own key                                | [ck-0189.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0189.md) |
| ck-0191 | Derive the wake failure report recipient                                                | [ck-0191.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0191.md) |
| ck-0206 | Recover wakes behind a stuck accepted wake and refuse wakes from a stale channel server | [ck-0206.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0206.md) |
