# Messages

Messages live in the coordination store: `msg send` commits the original before anything native
happens, and the recipient pulls it with `msg inbox`. The payload-free notice asks the recipient
to act now within existing authority and prompt only for a required user decision. One adapter
per harness delivers it to the role's current binding: a per-role wake file that the wake channel
announces, so it follows a `/clear` rebind, or one guarded Codex control-socket queue add.
Registry state, holds and pending questions guard every wake. A guarded or failed wake leaves
nothing outstanding, so the next stored original retries one wake. Three failed or guarded wakes
without an inbox read send one report to the configured coordinator from the reserved
`coordination-kit/watchdog` sender. Wakes withheld by the recipient's own pending question, a hold
on the role or its app, or a wake pause are expected and do not count.

The sender is the session's binding, the operator, or an address named with `--from`, which need
not be configured or registered, and each message records whether its sender was `verified` by a
session or `declared`. A send key derives the message ID from the sender and key, so an unattended
sender retries safely: the first write wins and a retry returns it as a duplicate. A refusal exits 3, distinct from a transient
failure, 1, so a runner knows when to retry.

Native or channel acceptance records a wake result. The recipient's inbox pull records message
delivery and prints every open message with its body, so the output depends only on the open
set. A message stays open until the recipient closes it as handled or superseded, or transfers
it; there is no deferral state. `msg peek` reads the same listing, or one message by ID with its
wake diagnostics, without recording anything. Message reads have no access control.

Reference: [messages](../reference/messages.md), [commands](../reference/commands.md#msg-send).

## Work items

| ID      | Title                                                                  | Link                                                                                       |
| ------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| ck-0004 | Scale the message store                                                | [ck-0004.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0004.md) |
| ck-0005 | Retry a busy transport                                                 | [ck-0005.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0005.md) |
| ck-0006 | Track Claude worker lineage                                            | [ck-0006.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0006.md) |
| ck-0009 | Fix the recipient status binding conflict                              | [ck-0009.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0009.md) |
| ck-0021 | Correct scheduled review decision and worker coverage                  | [ck-0021.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0021.md) |
| ck-0024 | Read exact messages and clarify retention                              | [ck-0024.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0024.md) |
| ck-0025 | Reserve review capacity for worker evidence                            | [ck-0025.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0025.md) |
| ck-0026 | Consolidate routine departure notices                                  | [ck-0026.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0026.md) |
| ck-0045 | One wake path that follows the role on both harnesses                  | [ck-0045.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0045.md) |
| ck-0051 | Resolve channels across project directories and report unresolved ones | [ck-0051.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0051.md) |
| ck-0057 | Allow messages from unbound senders                                    | [ck-0057.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0057.md) |
| ck-0061 | Restore bounded native worker visibility in reviews                    | [ck-0061.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0061.md) |
| ck-0062 | Make guarded wake and owner disposition evidence actionable            | [ck-0062.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0062.md) |
| ck-0069 | Preserve a user decision for each unverified original                  | [ck-0069.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0069.md) |
| ck-0097 | Continue bounded native worker coverage across slots                   | [ck-0097.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0097.md) |
| ck-0098 | Report exact question evidence during reviews                          | [ck-0098.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0098.md) |
| ck-0133 | Qualify native review queue and question evidence                      | [ck-0133.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0133.md) |
| ck-0134 | Route coordination notices from actionable transitions                 | [ck-0134.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0134.md) |
| ck-0147 | Sweep guarded unread work at eligible boundaries                       | [ck-0147.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0147.md) |
| ck-0151 | Migrate review receipts into Coordination Kit state                    | [ck-0151.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0151.md) |
| ck-0153 | Document the one-shot review scheduler contract                        | [ck-0153.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0153.md) |
| ck-0159 | Trust journaled messages and select routine role addresses             | [ck-0159.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0159.md) |
| ck-0160 | Act on authorized handoffs and reconcile exact message batches         | [ck-0160.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0160.md) |
| ck-0164 | Prioritize actionable scheduled review items                           | [ck-0164.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0164.md) |
