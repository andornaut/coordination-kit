# Messages

The store, not the native transport, holds every message. `msg send` commits the message before
anything native happens, so a lost or refused wake never loses a message, and the recipient pulls
its messages rather than receiving a payload.

- **Wakes carry no payload.** A wake is a notice that tells the recipient to run the exact command
  that reads its messages, act within its existing authority and prompt only for a required user
  decision. It grants no authority and never changes message state, so wake acceptance is evidence
  of transport only.
- **One wake path per harness.** A Claude session's wake file is announced by the wake
  channel its session launched, so a wake follows a `/clear` rebind without a new configuration.
  A Pi or Pi Roam session's wake file is printed by the relay its extension or plugin runs, which
  passes it to the session. A Codex session gets it in its current conversation. A wake steers
  a running turn of Pi, Pi Roam and Codex; Claude Code announces it at the next turn.
- **At most one outstanding wake.** Until the next `msg list`, a send coalesces behind the
  outstanding wake when that wake already covers its sender; a send from another sender gets a
  new wake, which becomes the outstanding one. A refused or failed wake leaves nothing
  outstanding, so the next send tries again.
- **Guards before transport.** Registry state, pending questions and a workspace wake pause
  withhold a wake, so a waiting session is not interrupted. Repeated failed or refused wakes
  that the recipient's own state does not explain alert the default role of the project at `.` at
  most once between the recipient's message reads, so a stuck session is noticed without a separate
  monitor or a configured recipient.
- **Declared senders.** A tool without a session, such as a delivery runner, names its sender
  with `--from`, configured or not. Each message records whether a session `verified` its sender
  or the sender was `declared`, so a recipient can weigh the request; work approval and owner
  acceptance still come from work and decision records.
- **Safe retries.** A send key derives the message ID, so an unattended sender can retry without
  duplicating a message. A refusal exits 3 and a transient failure 1, so a runner knows when a
  retry can help.
- **Explicit disposition.** A message stays open until its recipient closes it. One sent for
  information only needs no wake and no reply, so the read that shows it closes it. There is no
  deferral state: a wait belongs to the work item or question it depends on. A message read
  prints every open message, so its output depends only on the open set. It prints text, with
  each body indented so that a body cannot imitate another message, and names the next command.
- **No read access control.** The journal is plain files, so a CLI check would not stop a reader
  with filesystem access; filesystem access to the store is the boundary.

Reference: [messages](../reference/messages.md), [store](../reference/store.md#message-lifecycle),
[commands](../reference/commands.md#msg-send).
