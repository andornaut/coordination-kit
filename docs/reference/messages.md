# Messages

Roles exchange messages through the coordination store. Sending stores the original, then attempts
one wake that tells the recipient to collect its inbox. A wake carries no payload. Collection
records delivery, and the recipient closes each message once handled.

```sh
coordination-kit msg send --to dashboard/builder --body-file note.md --link work:dashboard:dash-0017
coordination-kit msg inbox --peek
coordination-kit msg inbox
coordination-kit msg close 00000000-0000-4000-8000-000000000001 --work dashboard:dash-0017
```

## Send a message

[`msg send`](commands.md#msg-send) gives the recipient, sender, body and link options. Each
message reports `senderVerification`:

- `verified` when the sending session is bound to the sender role or is its
  [handoff target](commands.md#identity), and for the watchdog's own reports.
- `declared` for a `--from` sender without that session, such as a delivery runner, and for the
  operator. See [declared senders](../design/messages.md) for how a recipient weighs it.

`fromConversation` is the conversation that sent a `verified` original, null for a `declared` one
and for the watchdog. During a handoff the source and the target send as the same role, and this
field tells them apart.

A body is valid UTF-8, nonempty, at most 1 MiB and matches no
[secret shape](store.md#message-lifecycle).

### Message keys

`--key KEY` makes a send safe to retry. A key is 1 to 256 characters from `A-Z`, `a-z`, `0-9` and
`.`, `_`, `:`, `-`. The message ID is the UUIDv5, in the URL namespace, of
`coordination-kit:msg:SENDER:KEY`, where `SENDER` is the sender's role key. So:

- the same sender, key and recipient again returns the stored original with `duplicate: true` and
  exit 0 without storing it again. The first write wins: a different body or links on a retry are
  ignored. While the original is unread and no recorded wake attempt covers it on the recipient's
  current binding, such as after a send that exited 1 before recording its wake or after a rebind,
  the retry attempts the wake under the same guards as a first send; otherwise it attempts none;
- the same sender and key for a different recipient is `id-conflict`;
- different senders may use the same key.

Without `--key` each send stores a new message with a random ID.

### Exit status

`msg send` exits 0 for a stored message or a duplicate, and otherwise follows the
[exit status rule](commands.md#output-and-exit-status): 2 for usage, including a malformed address
or key, `--default-role` with `--to APP/ROLE` and an unreadable `--body-file`; 3 for a refusal;
and 1 for a transient failure, such as `journal-busy` or `registry-unavailable`, which a retry may
clear.

The refusal codes for exit 3 are:

| Code                         | Cause                                                                        |
| ---------------------------- | ---------------------------------------------------------------------------- |
| `recipient-unregistered`     | `--to` names an unknown app or role, or a role with no registry entry.       |
| `role-ambiguous`             | `--to APP` without `--default-role` names an app with several roles.         |
| `sender-invalid`             | `--from` names a reserved identity, or no single configured role of its app. |
| `caller-unbound`             | Without `--from`, the session matches no registered role.                    |
| `caller-ambiguous`           | Without `--from`, both session variables are set or the session binds twice. |
| `id-conflict`                | The key's message ID is stored for another recipient or sender.              |
| `empty-body`                 | The body file is empty.                                                      |
| `invalid-body-encoding`      | The body file is not valid UTF-8.                                            |
| `body-too-large`             | The body is larger than 1 MiB.                                               |
| `secret-shaped-body`         | The body matches a secret shape.                                             |
| `invalid-link`               | A link kind or reference is malformed.                                       |
| `registry-role-unconfigured` | The registry has a role key the configuration no longer declares.            |

A runner without a session sends as its own address, configured or not:

```sh
coordination-kit --root /path/to/workspace msg send --from delivery-kit \
  --to dashboard --key run-42 --body-file report.md
```

## Read and close messages

- [`msg inbox`](commands.md#msg-inbox) collects the session role's open messages with their
  bodies. It marks `sent` messages `delivered`, clears the role's wake state and starts a new wake
  failure streak. A repeated read prints the same messages until the recipient closes them.
  `--all` also lists the role's closed messages, and `--peek` prints the listing without recording
  delivery.
- [`msg show ID`](commands.md#msg-show) prints one message with its body and wake diagnostics for
  any caller.
- [`msg history [ADDRESS]`](commands.md#msg-history) prints message events in order, metadata
  only, optionally those that touch the addressed roles or a declared sender.

Message reads have no access control: any caller that can run the CLI against the store can read
every message. Restrict filesystem access to the store instead.

A message is `sent`, then `delivered` when the recipient collects it with `msg inbox` or closes
it, then `handled` or `superseded`. It stays open until the recipient, or the operator, runs
[`msg close`](commands.md#msg-close), with `--continue` when it continues elsewhere. An open
message the recipient has read but not acted on stays in its inbox; track a wait in the work item,
question or hold it depends on.

To supersede several originals with one successor, name each additional original with `--also` and
cite the same evidence:

```sh
coordination-kit msg close "$first" --also "$second" --also "$third" \
  --superseded-by "$successor" --evidence "$decision"
```

The batch writes the same successor and evidence on every listed original in one transaction, or
nothing if any of them cannot be closed.

For `--evidence`, cite a durable artifact, commit or receipt as one token of at most 512
characters from letters, digits and `._:/#@+-`, starting with a letter or digit, such as
`artifact:OWNER/ITEM/receipt.json` for a file under `artifacts/` in the
[state directory](configuration.md#state).

## Record a user decision

When a message asks for an action that needs the user's decision, collect it with `msg inbox`,
record the prompt and choices in a question linked to that message, then record the user's exact
answer. Close the message after acting within that answer, or after recording the decline.

```sh
coordination-kit question open "$question_id" --message "$message_id" \
  --title "$displayed_prompt" --option "$first_choice" --option "$second_choice"
coordination-kit question answer "$question_id" --by user --text "$user_reply"
coordination-kit msg close "$message_id" --question "$question_id"
```

The question records the message ID and body digest. `msg close --question` checks that the
recipient owns the answered question and that it links to the same message, and records it as
evidence.

## Wake notices

`msg send` marks the recipient wake-pending and attempts at most one guarded wake. A wake outcome
never changes message state. A wake for a Claude role writes its [wake file](#wake-files), which the
[wake channel](#wake-channel) announces. A wake for a Codex role adds one guarded input to the
conversation's queue through the Codex control socket. Both carry the same fixed notice, text
format `action-v4`:

```text
Coordination Kit notice: run `coordination-kit msg inbox`, act on requests within your authority and ask the user only for their decisions.
```

The send reports its attempt as `wake.status`: `accepted`, `guarded`, `failed` or `ambiguous`;
`coalesced` when an outstanding wake already covers the original's sender; or `none` when no wake
is due. A sender the outstanding wake does not cover gets a new wake, so an accepted wake that
never reached the conversation holds back only further originals from the senders it covers.
A guarded wake leaves the messages in the inbox. [Wakes](store.md#wakes) gives the conditions,
guards and outcomes, and repeated failed or guarded wakes send one
[wake failure report](store.md#wake-failure-reports). `msg show ID` shows the first wake and the
latest outcome, reason, blocker and next safe action.

## Wake files

A wake file tells a Claude session that messages wait, without carrying them. Each role has one,
`.coordination-kit/wake/roles/<role>.json` in the [state directory](configuration.md#state), where
`<role>` is the role key, so `dashboard/builder` uses `wake/roles/dashboard/builder.json`.

```json
{ "schema": 1, "seq": 3, "role": "dashboard/builder", "count": 2 }
```

`seq` increases by one per write and `count` is the number of unread messages the wake covers.
The file is replaced atomically under a per-role lock. A torn or malformed file, whose seq is
unknown, is refused, and the wake fails. Because the file is keyed by role, a rebind changes
nothing for the channel.

## Wake channel

[`wake serve`](commands.md#wake-serve) is the stdio MCP server a Claude session launches. Add it
to the session's MCP configuration, as in the
[channel configuration example](https://github.com/andornaut/coordination-kit/blob/main/examples/claude-channel.mcp.json):

```json
{
  "mcpServers": {
    "coordination-kit": {
      "command": "node",
      "args": [
        "/absolute/path/to/workspace/node_modules/@andornaut/coordination-kit/dist/cli.js",
        "--root",
        "/absolute/path/to/workspace",
        "wake",
        "serve"
      ]
    }
  }
}
```

The server identifies itself as `coordination-kit`; Claude Code labels the channel by its key in
the MCP configuration. A session reads its MCP configuration only at launch, and `/mcp` reconnect
restarts the same command. The command names no kit version, and a running server
[replaces itself](#replacement-after-an-install) after an upgrade.

The channel takes its identity from the session: the role whose effective Claude conversation is
the launching session's `CLAUDE_CODE_SESSION_ID`. A process without a Claude session is refused with
`session-required`. Claude keeps a channel's environment for the life of the session, so after a
`/clear` the channel still holds the old ID. When no role is bound to it, the channel follows the
`/clear` lineage forward, by the same proof [role join](commands.md#role-join) uses: in every project
directory under `$CLAUDE_CONFIG_DIR/projects` (else `$HOME/.claude/projects`), the one transcript
whose header records a `clear` from that ID, for at most 16 steps. No successor, several, or a
fork or resume leaves it unresolved; it never guesses. While unresolved it checks the binding on
every poll and scans the lineage at most once a minute. Once resolved, the role stays fixed, so the
channel keeps announcing the role's wakes after `role join` rebinds it. A role renamed in the
configuration is resolved again under its new name.

After `notifications/initialized` the server polls the role's wake file after every client message
and every 5 seconds (`--poll DURATION`). Each seq increase emits one notification with the
[notice](#wake-notices) and `meta` `{"kind":"wake","seq":"N"}`. Increases between two polls
coalesce, a seq is never announced twice and a lower seq is never announced. A wake present when
the channel starts is announced once. A missing, torn or malformed file is skipped until a later
poll. While [wakes are paused](commands.md#wake-pause) the channel announces nothing, and it
announces a pending increase at the first poll after `wake resume`.

### Channel status file

When it resolves its role, the channel writes `.coordination-kit/channel/roles/<role>.json`.
`conversation` is the last binding the channel proved it serves; it is rewritten only after the
channel verifies `/clear` lineage to a new binding, checked at most once a minute. A failed write
never stops the channel. The file shows that a channel resolved its role, never that it is still
connected.

```json
{
  "schema": 2,
  "role": "dashboard/builder",
  "conversation": "UUID",
  "version": "VERSION",
  "distSha256": "HEX",
  "pid": 4242,
  "startedAt": "ISO",
  "argv": ["/usr/bin/node", "/root/node_modules/@andornaut/coordination-kit/dist/cli.js", "..."],
  "replaces": true
}
```

`replaces` is present when the server can replace itself after an install.

### Replacement after an install

Claude keeps a channel server's process for the life of the session. On each timed poll the server
compares its own digest with the `dist/cli.js` at its `argv[1]`. When the file differs, is unchanged
since the previous poll and reports its own digest through `--version --json`, the server runs it in
place with Node's `process.execve`. The process ID, arguments, stdin and stdout stay, so the session
keeps its connection and needs no reconnect. The new process takes over the finished handshake, the
last proven conversation and the last announced seq, then rewrites the status file. A partial or
broken install leaves the old server serving. A server run from source never replaces itself.

Servers before 24.7.0 do not do this and need a last reconnect or restart after the upgrade.

### Stale channel server

A server that has not been replaced runs code that is no longer installed. Before each Claude wake, the sender
compares the status file's `version` and `distSha256` with the package installed at its
`argv[1]`: the `version` in the `package.json` beside `dist/cli.js`, and that file's digest. When
either differs, the wake is `guarded` with `channel-server-stale`: the wake file does not advance
and nothing stays outstanding, so the next send checks again. A server whose status has `replaces`
is not stale for the first minute after the install: the wake file advances, and the new process
announces it. A server run from source, or one
whose installed package cannot be read, is never stale. [`status`](commands.md#status) lists each
role whose latest wake was refused this way under `staleChannels`. Reconnect the channel with
`/mcp`, or restart the session, so it records the installed version.
