# Common messages

Use `msg send` and `msg inbox` for role messages in the coordination store.

## Store messages

Sending stores the original before attempting a native wake. A wake asks the
recipient to check the inbox. Collection records delivery via `msg inbox`, and
`msg done` records handling. Check the actual native session to verify that a
live user prompt is visible. A unique [registry binding](store.md#writer-fence) supplies sender attribution when available.
Other sends show `from: "[unbound]"`, use queue intent and carry no native ID or worker
attribution. The recipient can handle either kind of original. Work approval and exact owner
acceptance still come from the applicable work and decision records.
[Recorded sender decisions](store.md#unverified-originals) remain available as evidence.

For a cross-project handoff, send through the shared coordinator root with an explicit
`--role ROLE` when native attribution is unavailable. Link the canonical work record and
include the exact approval or decision reference in the message. The recipient can start
steps already covered by that approval and ask about any remaining decision that blocks a
dependent step.

```bash
coordination-kit msg send --to archies-dog-walks/tech --body-file note.md --link work=ck-0017
coordination-kit msg status 00000000-0000-4000-8000-000000000001 --include-body
coordination-kit msg inbox --peek
coordination-kit msg inbox --include-body
coordination-kit msg done 00000000-0000-4000-8000-000000000001 --work ck-0017
coordination-kit msg retain 00000000-0000-4000-8000-000000000002 --reason "waits on art" \
  --next-review --evidence artifacts/art-review.json
coordination-kit msg retain 00000000-0000-4000-8000-000000000003 --reason "check after integration" \
  --until "${review_at:?Set a future ISO 8601 deadline}"
```

To supersede several originals with one successor, pass each additional original using
`--also ID` and attach the same evidence reference with `--evidence REF`. For example:

```bash
coordination-kit msg done "$first" --also "$second" --also "$third" \
  --superseded-by "$successor" --evidence "$decision"
```

The kit records the same successor and evidence on every listed original in one journal
transaction. If any original cannot be closed, the batch writes nothing. A batch returns
`{schema, results}` in input order, with the usual `message` and `duplicate` fields on each
result. Retrying the same disposition is safe.

Use `--role ROLE` on send, inbox, done, retain, transfer and exact body reads to select an address
without a native ID. Set a repository-local default, shared by linked worktrees, with
`git config --local coordination-kit.role ROLE`. With neither set, a sole configured role
is inferred. Explicit `--native-id` or `--worker` uses the existing native attribution
path before any default. Supply these flags separately from `--role`. In a multi-role workspace with no selected role, a unique ambient
native binding still works. Conflicting bindings require an explicit choice. A send with
no binding may still use the unattributed address.

An addressed inbox read records exact collection for transfers and linked questions.

For `--evidence`, cite a durable artifact, commit, or retained receipt. References start with an
alphanumeric character. Keep the proof in a dated file under the configured artifact directory
and reference it as `artifact:OWNER/ITEM/receipt.json`. A live `current.md` is a navigation
checkpoint and changes as work progresses.

## Record an explicit user decision

When a requested action needs a user decision, collect the original with
`msg inbox --include-body`. Record the prompt and choices in a question
linked to that original. After the user replies, record their exact answer
and any limits on the action. Close the original after handling the approved
action or recording the decline.

```sh
ck question open "$question_id" --message "$message_id" \
  --title "$displayed_prompt" --option "$first_choice" --option "$second_choice"
ck question answer "$question_id" --by user --text "$user_reply"
ck msg done "$message_id" --question "$question_id"
```

The question records the message ID and original body digest. The final command
checks that the recipient owns the answered question and that it links to the
same original. It records the question as evidence. The recipient still follows
the scope of the user's answer when acting.

- States are `sent`, `delivered` (the recipient's own `msg inbox` read), then `handled`, `superseded`
  or `retained`. The recipient alone closes an original.
- `msg send` stores the original, marks the recipient wake-pending and attempts at most one
  guarded wake, which carries no payload. Repeating the same original returns its recorded
  evidence without another native attempt. A wake outcome never changes message state.
- A recipient whose wake was guarded or failed keeps its originals in its inbox. The failed
  wake leaves nothing outstanding, so the next stored original attempts one new wake. After
  three guarded or failed wakes without an inbox read, the store sends one
  [wake failure report](store.md#wake-failure-reports) to the workspace coordinator.
  A configured scheduled review also wakes it once per review while they stay unread
  ([store wakes](store.md#wakes)). `--intent unblock` marks urgency for the recipient; it
  creates no coordinator notice.
- For a standalone Codex role with an archived conversation, the next wake can
  rebind the role to a single live conversation with the exact same title in its
  registered checkout. If the archive or replacement cannot be verified, the
  existing binding and queued originals stay in place.
- On a wake, collect the durable originals with
  `coordination-kit msg inbox --role ROLE --include-body`. Act now within existing authority.
  Prompt the user only if an action requires their decision. Preserve existing holds.
  A single wake can cover several originals. Collection records delivery only.
- Output is one JSON object, identical for Claude and Codex callers. `msg status ID` and
  `msg history` show metadata by default. `msg status ID --include-body` reads one exact original
  without recording delivery. `msg history --include-body` includes available bodies in
  the selected history. Inbox and dispositions remain recipient actions.
- `msg status ID` shows the earliest exact association in `firstWake` and the latest outcome,
  reason code, blocker reference and next safe action in `wake`. A coalesced original
  references the outstanding wake and has its own outcome. Older messages without an exact
  association have `firstWake: null`.
- Codex wake guards use `native-notice-already-queued` when a complete queue inventory shows a
  matching inbox notice. When queue clearance cannot be verified, the finite reasons are
  `native-notice-queue-incomplete`, `native-notice-queue-pagination-unverified`,
  `native-notice-queue-timeout`, `native-notice-queue-refused` and
  `native-notice-queue-unverified` for an unclassified read failure. Earlier events can use
  `native-notice-queue-unverified` for both a match and a read failure. Both outcomes keep
  the original unread and withhold another native wake. Use the next safe inbox pull.
- `msg inbox --peek` shows the current role's unread originals and wake metadata without recording
  delivery, clearing a guard or sending native input. The scheduled review preserves the same
  metadata for its review slot. Use the store surfaces while a question or unknown state is
  guarded.
- `msg retain` takes exactly one boundary. Use `--until` with a timezone-qualified ISO instant,
  `--next-review` for the first scheduled review after retention, or `--next-boundary TEXT` to
  keep a dependency or hold description. Existing boundary text remains valid.

Schema, wakes and the writer fence are in [the coordination store](store.md).

When the workspace checkout binding fails, message commands report the
specific rebind refusal, such as `rebind-binding`. Resolve the checkout
binding before retrying the original operation.
