# Messages

`msg send` stores the message before attempting a wake. If the wake fails, the recipient can still
read the message.

- **Wakes carry no payload.** A wake tells the recipient how to read messages, act within its authority
  and ask for any necessary decision. It grants no authority and leaves message state unchanged.
  Acceptance confirms only that the transport accepted the notice.
- **Wake delivery by harness.** One [wake service](../reference/service.md) per user announces the
  wake files of Claude, Grok, Pi, Pi Roam and Vibe sessions, so sessions need no watching process of their own.
  It runs the kit of each workspace for every decision and has a protocol number of its own, so a
  new release changes neither the service nor its clients. A Codex session gets it in its current conversation. A Claude, Grok or Vibe session
  without a connection to the service gets none: the attempt is refused with
  `manual-list-required`, and the recipient reads its messages by hand. A wake steers a running
  turn of Pi, Pi Roam, Codex and Vibe; Claude Code and Grok get it at the next turn.
- **At most one outstanding wake.** For 10 minutes, messages from senders named in an outstanding
  wake share that notice. A different sender or a later message triggers a new wake. If a wake fails
  or is refused, the next send retries.
- **Guards before transport.** A registry check, a pending question or a workspace pause can prevent
  delivery. Repeated unexpected failures alert the coordinator's default role at most once between
  the recipient's message reads.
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
