---
title: Messages and wakes
read-when: You change sending, reading, closing or how unread messages wake a recipient
---

## Current state

`msg send`, `msg list`, `msg show`, `msg close` and `msg history` form the one message path. A send
stores the message first, then attempts a guarded wake. Recipients pull their messages. Each harness
has one wake adapter: a wake file for Claude, Pi and Pi Roam, which `wake serve` or `wake stream`
announces, and the control socket for Codex. A Vibe session reads its messages by hand.

## Decisions

- Every send is durable before any native action, and a message closes with one write (ck-0017).
  `msg close` with several IDs closes all of them or none (ck-0257).
- `msg list` takes the messages offered to the calling session in one transaction (ck-0251).
  `msg list --peek` prints the same listing and records nothing (ck-0219).
- A plain shell sends as the operator, and `--from` names a declared sender without a session. Each
  message reports its sender as `verified` or `declared`. With neither `--from` nor `--workspace`, a
  session that no role has is refused as `caller-unbound` (ck-0184).
- `msg close` takes only message IDs. A close records no work item, successor, question or evidence,
  and a question names no message (ck-0278 D1).
- `msg send` returns the same JSON on every harness: a wake status with reason codes and safe
  references, never native payloads (ck-0017). Within a store, repeating a send with the same sender,
  `--key` and addressee returns the stored message (ck-0184). It attempts a wake only while the message
  is untaken and no wake of it still stands.
- The wake completion event records the Codex outcome: accepted, refused, failed or ambiguous. A
  Codex wake is sent once and nothing resends it, since a repeated wake costs one `msg list`
  (ck-0254).
- Bodies over 1 MiB are refused (ck-0017).
- A message may be closed before it is taken. This leaves other messages and the wake state
  unchanged (ck-0113).
- Any caller can read bodies through `msg show`, because filesystem access to the store is the
  boundary (ck-0162).
- A message stays open until it is closed (ck-0184). A wait is tracked in the work item or question
  it depends on.
- A pending question withholds only the wakes of the session that asked it (ck-0251).
- Answering or cancelling a question attempts one wake for each session of the role that has
  messages offered to it (ck-0253).
- A refused or failed wake leaves nothing outstanding, so the next send tries again (ck-0184). An
  accepted or ambiguous wake stays outstanding until its session reads its messages, is removed or renamed
  or moves to another conversation (ck-0253).
- An outstanding wake covers later messages only from senders it already covers. A message from
  another sender gets a new wake, because an accepted wake may never have reached the conversation
  (ck-0206).
- The Codex adapter requires a root thread that takes direct input and waits on no question or
  approval, and adds no wake while an earlier notice is queued. It steers a running turn, and queues
  the notice when the session is idle or the steer is refused (ck-0263).
- A queued Codex notice is reported separately from an unreadable queue:
  `native-notice-already-queued` and `native-notice-queue-*` (ck-0062).
- `msg show` gives the latest wake of a message, with its outcome, reason and wake ID
  ([`src/store/messages/wakeEvidence.ts`](../../src/store/messages/wakeEvidence.ts)).
- A wake notice gives the number of waiting messages, up to three senders and the exact `msg list`
  command, never message text (ck-0261).

## Limits

- Claude Code announces a wake only at the next turn, not within a running one (ck-0263).
