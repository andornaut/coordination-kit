---
title: Messages and wakes
read-when: You change sending, the inbox, closing or how unread messages wake a recipient
updated: 2026-12-24
---

## Current state

`msg send`, `msg inbox`, `msg show`, `msg close` and `msg history` form the one message path. A send
stores the message first, then attempts a guarded wake. Recipients pull their messages. Each harness
has one wake adapter: a wake file for Claude, Pi and Pi Roam, which `wake serve` or `harness wakes`
announces, and the control socket for Codex. A Mistral session reads its inbox by hand.

## Decisions

- Every send is durable before any native action, and a message closes with one write (ck-0017).
  `msg close` with several IDs closes all of them or none (ck-0257).
- `msg inbox` takes the messages offered to the calling session in one transaction (ck-0251).
  `msg inbox --peek` prints the same listing and records nothing (ck-0219).
- A plain shell sends as the operator, and `--from` names a declared sender without a session. Each
  message reports its sender as `verified` or `declared`. A session that no crew has is refused as
  `caller-unbound` (ck-0184).
- A request that needs a user decision is recorded with `question open --message`, which stores the
  message ID and body digest. `msg close --question` accepts only the user's recorded answer to that
  question (ck-0162).
- `msg send` returns the same JSON on every harness: a wake status with reason codes and safe
  references, never native payloads (ck-0017). Repeating a send with the same `--key` and addressee
  returns the stored message (ck-0184). It attempts a wake only while the message is untaken and no
  wake of it still stands.
- The wake completion event records the Codex outcome: accepted, refused, failed or ambiguous. A
  Codex wake is sent once and nothing resends it, since a repeated wake costs one inbox check
  (ck-0254).
- Bodies over 1 MiB are refused (ck-0017).
- A message may be closed before it is taken. This leaves other messages and the wake state
  unchanged (ck-0113).
- Any caller can read bodies through `msg show`, because filesystem access to the store is the
  boundary (ck-0162).
- A message stays open until it is closed (ck-0184). A wait is tracked in the work item or question
  it depends on.
- A pending question withholds only the wakes of the session that asked it (ck-0251).
- Answering or cancelling a question attempts one wake for each session of the crew that has
  messages offered to it (ck-0253).
- A refused or failed wake leaves nothing outstanding, so the next send tries again (ck-0184). An
  accepted or ambiguous wake stays outstanding until its session reads the inbox, leaves, is renamed
  or moves to another conversation (ck-0253).
- An outstanding wake covers later messages only from senders it already covers. A message from
  another sender gets a new wake, because an accepted wake may never have reached the conversation
  (ck-0206).
- The Codex adapter requires a root thread that takes direct input and waits on no question or
  approval, and adds no wake while an earlier notice is queued. It steers a running turn, and queues
  the notice when the session is idle or the steer is refused (ck-0263).
- A queued Codex notice is reported separately from an unreadable queue:
  `native-notice-already-queued` and `native-notice-queue-*` (ck-0062).
- `msg show` gives the first and the latest wake of a message and the next safe action (ck-0062).
- `msg close --work` records the item a message continues in, without checking that the item exists
  or is open (ck-0254).
- A wake notice gives the number of waiting messages, up to three senders and the exact inbox
  command, never message text (ck-0261).

## Limits

- Claude Code announces a wake only at the next turn, not within a running one (ck-0263).
