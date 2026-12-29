# Messages

The store, not the native transport, holds every message. `msg send` commits the message before
anything native happens, so a lost or refused wake never loses a message, and the recipient pulls
its messages rather than receiving a payload.

- **Wakes carry no payload.** A wake is a notice that tells the recipient to run the exact command
  that reads its messages, act within its existing authority and prompt only for a required user
  decision. It grants no authority and never changes message state, so wake acceptance is evidence
  of transport only.
- **Wake delivery by harness.** One [wake service](../reference/service.md) per user announces the
  wake files of Claude, Pi and Pi Roam sessions, so sessions need no watching process of their own.
  It runs the kit of each workspace for every decision and has a protocol number of its own, so a
  new release changes neither the service nor its clients. A Codex session gets it in its current conversation. A Vibe session
  has no native wake: when the other guards clear, the attempt is refused with
  `manual-list-required`, and the recipient reads its messages by hand. A wake steers a running
  turn of Pi, Pi Roam and Codex; Claude Code announces it at the next turn.
- **At most one outstanding wake.** While a wake is outstanding, a send coalesces behind it when
  it already covers its sender; a send from another sender, or one 10 minutes later, gets a new wake, which
  becomes the outstanding one. So a session whose turn failed, for example on a usage limit, is woken again. A refused or failed wake leaves nothing outstanding, so the next send tries again.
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
  duplicating a message. A send refusal exits 3 and a transient failure before storage 1. A wake
  failure after storage is reported in `wake.status` and does not change the successful exit.
- **Explicit disposition.** A message stays open until its recipient closes it. One sent for
  information only needs no wake and no reply; the next `msg list` that takes it closes it, while
  `--peek` and `msg show` only read. There is no deferral state: a wait belongs to the work item or
  question it depends on. `msg list` prints the messages offered to the calling session with their
  bodies, then the role's other open messages without bodies. It indents each body so that a body
  cannot imitate another message, and names the next command when one follows.
- **No read access control.** The journal is plain files, so a CLI check would not stop a reader
  with filesystem access; filesystem access to the store is the boundary.

Reference: [messages](../reference/messages.md), [store](../reference/store.md#message-lifecycle),
[commands](../reference/commands.md#msg-send).
