# Messages

Roles exchange messages through the coordination store. Sending stores the message, then attempts
a wake that tells a session of the role to read its messages. A wake names the senders, never what they
wrote. The session
that reads a message with `msg list` takes it, and any session of the role closes it once handled.

```sh
coordination-kit msg send --to dashboard/builder --body-file note.md --link work:dashboard:dash-0017
coordination-kit msg list --peek
coordination-kit msg list
coordination-kit msg close 00000000-0000-4000-8000-000000000001
```

## Send a message

[`msg send`](commands.md#msg-send) gives the addressee, sender, body and link options. A message
goes to one of:

- a role, `--to PROJECT/ROLE`, or `--to PROJECT` for the project's default role: it is offered to the role's
  lead;
- an item, `--to PROJECT:WORK_ID`: it goes to the role that owns the open item and is offered to the
  item's assignee, else the lead;
- one session, `--to PROJECT/ROLE --harness HARNESS`, or `--to PROJECT` for the default role: it is offered to and wakes
  only the role's session on that harness, whether it leads or not. Any
  caller may send it, also to another session of its own role. While that session does not run, the
  message waits for it; to reach whoever runs, send to the role.

When the session a role or item message is offered to does not run, the first session
of the role that runs, in the order of `session list`, may take it.

Each message reports `senderVerification`:

- `verified` when the sending session is a member of the sender role, and for the watchdog's own
  reports.
- `declared` for a `--from` sender without that session, such as a delivery runner, and for the
  operator. See [declared senders](../design/messages.md) for how a recipient weighs it.

`fromSession` is the [key](commands.md#sessions) of the session that sent a message, in the root it was sent from, null for
a `declared` sender without that session, the operator, the watchdog and a message stored before
release 30.2.0. `fromConversation` is the conversation that sent a `verified` message, null for a
`declared` one and for the watchdog. `fromRoot` is the root of the other workspace whose role `from`
is, null for a message from this root.

A body is valid UTF-8, nonempty, at most 1 MiB and matches no
[secret shape](store.md#message-lifecycle).

### Messages to another workspace

`msg send --workspace PATH` stores the message in the store of the root at PATH, the folder with
its `coordination-kit.json`, absolute or relative to the working directory, on the same machine. It
attempts the wake there under that root's registry and [wake pause](commands.md#wake-pause). No
list or configuration names the workspaces, and nothing checks the sender. A PATH in a linked
worktree means the same folder of the primary checkout, as for any [root](commands.md#root).

- It takes an optional `--to ADDRESS`, also with `--harness`, where `PROJECT` means the
  project's default role. Without it, the message goes to the default role, or only role, of the project
  at `.` there; without one project at `.` it is `recipient-required`, which lists the roles.
- From a registered session, the sender is that session's role and its own root: the target stores
  `from` as the reserved `coordination-kit/workspace` with `fromAddress`, `fromSession` and `fromRoot`
  beside it, so no reader there takes the role for one of its own. `msg list` and `msg show` print
  `From: ADDRESS (HARNESS) in PATH` and the reply command, and JSON gives `from`, `fromSession` and
  `fromRoot`. The message is `declared`.
- Without a session variable the sender is the operator, with no root.
- A send is never refused for its sender. A session whose role cannot be found, for any reason
  such as `caller-unbound`, `caller-ambiguous` or an unreadable registry or configuration of its
  own root, is an unknown session: JSON gives `from` as `coordination-kit/workspace` and `fromRoot`
  as its root, or null without one. The text reads `From: unknown session in PATH` with
  `Reply: msg send --workspace PATH --to ADDRESS --body TEXT`, ADDRESS being a role to name there, or
  `From: unknown session` without a reply when it has no root.
- `--key`, `--body-file` and `--fyi` work as within a root; a key is the sender's own in its root,
  by the root's resolved path. `--from`, a `PROJECT:WORK_ID` recipient and a `work` link
  are usage errors.
- A PATH that is the caller's own root sends as without `--workspace`, from a registered session
  or the operator; an unknown session sends there as to another workspace.
- A configuration this version cannot read is `workspace-unreadable`, with the fixed configuration
  filename, the problem and the restore action. An invalid registry, a broken store or journal chain,
  a corrupt journal, or a session of an unconfigured role maps to `workspace-unreadable` with the path
  and problem. These permanent mappings do not include generic I/O failures, which pass through
  unchanged under [exit status](#exit-status). Nothing is stored.

A Codex wake there names that root's installed `node_modules/@andornaut/coordination-kit` when it
has one, else the sender's own CLI.

### Messages for information only

`msg send --fyi` sends a message that the recipient has to know but needs no action, such as a completed delivery. It goes to any
addressee and takes the other options of a send. It wakes nobody and does not count as waiting: not
for a wake, a start announcement, a wake failure report, `session join` or the `unread` of `status`.
The next `msg list` shows it, marked, and closes it in the same transaction; `--peek` does not
close it. Until then it is an open message, which `project remove` reports.

### Message keys

`--key KEY` makes a send safe to retry. A key is 1 to 256 characters from `A-Z`, `a-z`, `0-9` and
`.`, `_`, `:`, `-`. The message ID is the UUIDv5, in the URL namespace, of
`coordination-kit:msg:SENDER:KEY`, where `SENDER` is the sender's role address, also with
`--harness`; from another workspace it is the JSON array `["ROOT","ADDRESS"]` for a session, with the
resolved root, and `[null,"coordination-kit/operator"]` for the operator. So:

- the same sender, key and addressee again returns the stored message with `duplicate: true` and
  exit 0 without storing it again. The first write wins: a different body, links or `--fyi` on a
  retry are ignored. While the message is untaken and no recorded wake attempt of it still stands, by the
  same rule as an [outstanding wake](store.md#wakes) (refused before it had a target, or to the
  conversation its session has now), such as after a send whose wake failed before it was recorded,
  the retry
  attempts the wake under the same guards as a first send; otherwise it attempts none;
- the same sender and key for a different addressee is `id-conflict`;
- different senders may use the same key.

Without `--key` each send stores a new message with a random ID.

### Exit status

`msg send` exits 0 for a stored message or a duplicate, and otherwise follows the
[exit status rule](commands.md#output-and-exit-status): 2 for usage, including a malformed address
or key, no `--to` without `--workspace` and an unreadable `--body-file`; 3 for a refusal, including
the permanent `workspace-unreadable` mappings above; and 1 for generic I/O or a transient failure
before the message is stored. `journal-busy` and `registry-unavailable` are transient exit 1 failures,
which a retry may clear. A wake that fails after that does not change the exit status: `wake.status`
is `failed`.

The refusal codes for exit 3 include:

| Code                         | Cause                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------- |
| `recipient-unknown`          | `--to` names an unknown project or role.                                      |
| `work-not-open`              | `--to PROJECT:WORK_ID` names an item without an open work file.               |
| `project-unknown`            | `--to PROJECT:WORK_ID` names a project that is not configured.                |
| `owner-unresolved`           | The `role` in that item's work file names no role of its project.             |
| `session-missing`            | The role has no session of `--harness`.                                       |
| `sender-invalid`             | `--from` names a reserved identity, or no configured role of its project.     |
| `caller-unbound`             | Without `--from`, the session matches no registered role.                     |
| `caller-ambiguous`           | Without `--from`, the environment has the session variables of two harnesses. |
| `id-conflict`                | The key's message ID is stored for another recipient or sender.               |
| `empty-body`                 | The body file is empty.                                                       |
| `body-encoding-invalid`      | The body file is not valid UTF-8.                                             |
| `body-too-large`             | The body is larger than 1 MiB.                                                |
| `body-secret`                | The body matches a secret shape.                                              |
| `link-invalid`               | A link kind or reference is malformed.                                        |
| `registry-role-unconfigured` | The registry has an address the configuration no longer declares.             |
| `workspace-missing`          | `--workspace` names no folder with a `coordination-kit.json`.                 |
| `workspace-unreadable`       | Invalid configuration or registry, broken store, or unconfigured role.        |
| `recipient-required`         | `--workspace` without `--to` names a root without one project at `.`.         |

A runner without a session sends as its own address, configured or not:

```sh
coordination-kit --root /path/to/workspace msg send --from release-runner \
  --to dashboard --key run-42 --body-file report.md
```

## Read and close messages

- [`msg list`](commands.md#msg-list) takes the messages offered to the calling session in one
  transaction, including those a session that no longer runs or has left had taken, and prints
  them with their bodies. It lists the role's other open messages without bodies, with the session
  that has each. Taking clears a wake that went to the session and starts a new wake failure streak
  for the role. A repeated read prints the same messages until they are closed. `--peek` prints the
  listing without taking anything.
- [`msg show ID`](commands.md#msg-show) prints one message with its body and wake diagnostics for
  any caller.
- [`msg history [ADDRESS...]`](commands.md#msg-history) prints message events in order, metadata
  only, optionally those that touch the addressed roles or a declared sender.

Message reads have no access control: any caller that can run the CLI against the store can read
every message. Restrict filesystem access to the store instead.

A message is `sent`, then `taken` when a session takes it with `msg list`, then `closed`. It stays
open until a session of the role, or the operator, runs [`msg close`](commands.md#msg-close); an
untaken message may be closed too. A taken message stays with its session while that session runs; track a wait in the work item or question it
depends on. [`session remove`](commands.md#session-remove) closes the open messages sent to the removed
session alone and returns the ones it had taken to `sent`, waking a running session of the role.

`msg close` takes several IDs and closes them all, or none if any of them cannot be closed.

## Record a user decision

When a message asks for an action that needs the user's decision, take it with `msg list`,
record the prompt and choices in a question, then record the user's exact
answer. Close the message after acting within that answer, or after recording the decline.

```sh
coordination-kit question open "$question_id" --title "$displayed_prompt" \
  --option "$first_choice" --option "$second_choice"
coordination-kit question answer "$question_id" --text "$user_reply"
coordination-kit msg close "$message_id"
```

An answer wakes each session of the role that has messages offered to it.

## Wake notices

`msg send` wakes the role. A wake outcome never changes message state. A send with `--harness`
wakes that session alone; any other wakes each session of the role that has messages offered to
it, the item's assignee or the lead for the new message; see [wakes](store.md#wakes). A wake for a
Claude, Pi or Pi Roam session writes its [wake file](#wake-files), which its
[wake server](#wake-channel) or [relay](#pi-wake-relay) announces. A wake for a Codex session goes
through the Codex control socket: it steers a running turn, else it adds one input to the
conversation's queue. Both carry the same notice, text format
`action-v6`. It gives the number of messages waiting for the session and up to three of their senders,
a role of another workspace by its address there, and never message text. It then names the exact
command: `node`, the CLI path and `--root`, quoted for a shell. When the senders cannot be read, the
notice starts at `run`.
A caller without a CLI path names the installed `coordination-kit` command.

```text
Coordination Kit notice: 2 messages from dashboard/builder and ops. Run `node /srv/ws/node_modules/@andornaut/coordination-kit/dist/cli.js --root /srv/ws msg list`, act on requests within your authority and ask the user only for their decisions.
```

A Codex claim records the command and the senders with the format, and its wake sends those exact bytes, so
an open claim still reads after the CLI path or root changes.

The send reports its attempt as `wake.status`: `accepted`, `refused`, `failed` or `ambiguous`;
`coalesced` when an outstanding wake to the session already covers the message's sender; or `none`
when no wake is due. Of several sessions woken, it reports the first accepted wake, else the last
attempted. A sender the outstanding wake
does not cover gets a new wake, so an accepted wake that never reached the conversation holds back
only further messages from the senders it covers.
A refused wake leaves the messages open. [Wakes](store.md#wakes) gives the conditions,
guards and outcomes, and repeated failed or refused wakes send one
[wake failure report](store.md#wake-failure-reports). `msg show ID` shows the
latest outcome and reason.

## Wake files

A wake file tells a Claude, Pi or Pi Roam session that messages wait, without carrying them. Each session has
one, `.coordination-kit/wake/<name>.json` in the [state directory](configuration.md#state), named
after the session, so the session `dashboard-builder` uses `wake/dashboard-builder.json`.

```json
{ "schema": 2, "seq": 3, "session": "dashboard-builder", "count": 2 }
```

`seq` increases by one per write and `count` is the number of messages offered to the session that its next `msg list` takes.
The file is replaced atomically under a per-session lock. A torn or malformed file, whose seq is
unknown, is refused, and the wake fails. Because the file is keyed by the session's name, a new
conversation changes nothing for the server. [session remove](commands.md#session-remove) removes it. A
server that lives through a removal and a join, or a rename, of its session records its status again,
starts its watch again as at a [start](#wake-channel) and announces the new file's wakes from seq
1; a file absent for a moment announces no earlier wake again.

## Wake channel

<a id="wake-server"></a>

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
the MCP configuration. Its MCP instructions, which survive `/clear`, say that each event is a wake,
and name the same command as the [notice](#wake-notices). A session reads its MCP configuration
only at launch, and `/mcp` reconnect restarts the same command. The command names no kit version, and a running server
[replaces itself](#replacement-after-an-install) after an upgrade.

The server takes its identity from the session: the Claude session whose conversation, or a
conversation in its [clear chain](registry.md#clear-chain), is the launching
`CLAUDE_CODE_SESSION_ID`, else the session the launch ID's transcripts prove it was
[cleared from](store.md#rebind-after-clear) before a command recorded it. A process without a Claude session is refused with `session-required`.
Claude keeps a server's environment for the life of the session, so after a `/clear` the server
still holds the launch ID, which the session's next command moves to its clear chain. The server
finds its session again at every poll, so a session recorded after the server started, a new
conversation and a renamed role apply at once.

After `notifications/initialized` the server polls its session's wake file after every client message
and every 5 seconds. Each seq increase emits one notification with the
[notice](#wake-notices) and `meta` `{"kind":"wake","seq":"N"}`, once a check at that poll finds
that messages offered to the session still wait; a session that already read them gets no wake.
Increases between two polls
coalesce, a seq is never announced twice and a lower seq is never announced. At each start of its
watch (the server's start, the first poll that finds its session after a later join, and a new
session record after a removal and a join or a rename) the server writes its status file, then asks
whether messages offered to the session wait, and announces once if they do: the wake file's seq,
or seq 0 when the session has no wake file yet, as when its first message came before the server
ran. Otherwise the present seq counts as announced, so a restart does not repeat it. The seq is
read before that check, so a wake written during it is checked too, and one written before the next
poll is the one announcement. A replaced server keeps the seq its predecessor announced only for
the same session record. A torn or malformed file is skipped until a later poll. While
[wakes are paused](commands.md#wake-pause) the server announces nothing, and it announces a
pending increase at the first poll after `wake resume`.

The check reads the store in a short-lived child process of the same CLI, because reading a long
journal takes memory that a process keeps. The child has 30 seconds. When it fails, the server
announces the wake without its senders.

### Held wakes

With [`--hold-in DIR`](commands.md#wake-serve) the server announces no wake while the working
directory of its parent, the process that started it, is one of the directories, compared as
resolved paths. Other MCP traffic passes. While a wake is held the server reads that directory
every 250 milliseconds, and announces the latest wake once the parent works elsewhere. When the
parent has ended or its directory cannot be read, the wake is not sent. A held wake stays
outstanding for the next server while its messages wait, and is no problem in
`status`. The hold lasts over a [replacement](#replacement-after-an-install).

### Channel status file

<a id="wake-server-file"></a>

When it finds its session, the server writes `.coordination-kit/wake/<name>.server.json`, and
rewrites it when the session's role or conversation changes. A failed write never stops the
server. While the recorded process runs and its command line is still the recorded server's, a Claude or Pi
session [runs](commands.md#sessions). Pi Roam liveness instead comes from the socket's `list` state: `idle` and
`working` are live, `archived` is stopped, and `missing`, an unreadable reply or an unknown state is blocked.

One server serves a session. A server that finds the file naming another process's live server, for
example after the user resumed an older conversation of the session, neither writes the file nor
announces wakes, and checks again at each poll, so it takes over once the other one ends. A
replacing server keeps the process ID and is unaffected.

```json
{
  "schema": 4,
  "session": "dashboard-builder",
  "address": "dashboard/builder",
  "conversation": "UUID",
  "version": "VERSION",
  "distSha256": "HEX",
  "pid": 4242,
  "startedAt": "ISO",
  "argv": ["/usr/bin/node", "/root/node_modules/@andornaut/coordination-kit/dist/cli.js", "..."],
  "replaces": true
}
```

`replaces` is present when the server can replace itself after an install. A Pi relay adds
`frontend`, `{pid, startTime, cwd}`, the Pi process that started it.

### Replacement after an install

Claude keeps a wake server's process for the life of the session. On each timed poll the server
compares its own digest with the `dist/cli.js` at its `argv[1]`. When the file differs, is unchanged
since the previous poll and reports its own digest through `--version --format json`, the server runs it in
place with Node's `process.execve`. The process ID, arguments, stdin and stdout stay, so the session
keeps its connection and needs no reconnect. The new process takes over the finished handshake, the
last proven conversation, its session's name and join time and the last announced seq, then
rewrites the status file. A partial or
broken install leaves the old server serving. A server run from source never replaces itself.

### Stale wake server

<a id="stale-wake-server"></a>

A server that has not been replaced runs code that is no longer installed. Before each Claude wake, the sender
compares the status file's `version` and `distSha256` with the package installed at its
`argv[1]`: the `version` in the `package.json` beside `dist/cli.js`, and that file's digest. When
either differs, the wake is `refused` with `wake-server-stale`: the wake file does not advance
and nothing stays outstanding, so the next send checks again. A server whose status has `replaces`
is not stale for the first minute after the install: the wake file advances, and the new process
announces it. A server run from source, or one
whose installed package cannot be read, is never stale. [`status`](commands.md#status) lists each
session whose latest wake was refused this way under `staleServers`. Reconnect the server with
`/mcp`, or restart the session, so it records the installed version.

### Pi wake relay

<a id="pi-wake-relay"></a>

Pi and Pi Roam sessions read wakes through [`wake stream`](commands.md#wake-stream), which
works as a wake server that polls every 2 seconds and whose notifications are JSON lines on
stdout. Its parent puts each line's `text` in front of the session as a user message, which starts a turn when the session is idle and
steers a running one, so the agent sees it at its next step, and ends the relay by closing its stdin, also by ending.

- Pi: the extension at `harness extension pi` starts one relay for the current session at each
  session start. After `/new` it passes every conversation the Pi process left by `/new`, so the
  role session moves to the new conversation also when two `/new` follow each other at once. A
  fork, a resume and a new Pi process start no move: the forked conversation is no session until it
  joins. Pi gives each bash command `PI_SESSION_ID`, the current conversation.
- Pi Roam: the plugin at `harness extension pi-roam` runs in the Pi Roam server. Its worker part
  gives each bash command `PI_ROAM_SESSION_ID` only after root confirmation. The shell prefix always
  unsets ambient `COORDINATION_KIT_ROOT` and exports shell-quoted session and root values only after
  confirmation. Pending root metadata stores a non-null `model` and gets no bash export or wake relay.
  Enabled root metadata has `model: null`. Socket enable uses present metadata and AgentKind state.
  Worker bash independently requires confirmation of matching, non-null AgentKind and SessionSettings models
  before export, and wake relay independently requires confirmation of a matching, non-null worker-reported model
  before use.
  Valid metadata is required for worker bash and wake relay. Older kits, older plugins and existing
  sessions without valid metadata are refused. `readCoordinationRoot` returns valid metadata or throws,
  never undefined. Empty, filtered-empty, failed, loading and stale-unknown list outcomes fail closed.
  Visible ThingsList rows remain caller-filtered and cannot prove that no hidden second root exists.
  This is not complete uniqueness, a complete fix for the original hazard, or a trusted unfiltered
  existence proof.
  A session belongs to one workspace, and a second workspace can get no relay for it. Every 5 seconds
  the plugin reads [`session list`](commands.md#session-list) of one root after another, and keeps one
  relay per `pi-roam` session of the root that exists on the server and is not archived. Servers that
  share a root each relay only their own sessions. A session that leaves the registry, is archived or
  is removed loses its relay. Relay loss alone does not establish liveness: registry membership and the socket's
  `list` state determine whether its wakes are refused and [`session remove`](commands.md#session-remove) works.
  Its relay can start again after a valid enabled restore when the session is registered and its independent model
  confirmation succeeds. A session whose
  worker only ended after idling keeps its relay. A session whose name or join time changes, by a rename or
  by a removal and a join, gets a new relay. Each wake goes to the session
  with the request ID `SESSION:SEQ:START`, START being the time in milliseconds at which its relay
  started: a retry is placed once, and a new relay places the wake it announces again while messages
  wait, as after a valid enabled restore or a server restart. A start without a wake file announces seq 0,
  so a session's first message, sent before its relay ran, has `SESSION:0:START`. A try to place a wake
  fails when Pi Roam refuses it or does not answer in 30 seconds. After five failed tries the plugin
  reports it and ends that relay, and the next poll after a delay starts it again: 30 seconds,
  doubling with each failure in a row up to 10 minutes. The new relay announces the wake again while
  its messages wait.
- The plugin runs the CLI in the root's own `node_modules`, and its own copy when the root has none.
  Relay children scrub ambient root and caller identity and receive only confirmed roots and session
  identity. No legacy worker, relay, socket create/enable or launcher fallback remains. When
  `session list` of a root fails, the plugin reports it once, keeps the relays that run, and tries
  that root again after the same delays, while it serves the others. A root that disappears loses its
  relays. A root or model failure of one session is reported once and isolated, so healthy sessions
  continue; a different failure, or the same failure after recovery, is reported again.
- One Roam server serves all workspaces with one installed plugin folder. Pi Roam refuses a plugin name that
  two installed folders claim, so installing the plugin of a second root on the same server turns the plugin off for
  both, and nothing is relayed. `pi-roam plugin remove FOLDER` with the second folder undoes it.
  `pi-roam plugin install FOLDER --yes` installs the folder in place, and the installation lasts
  over server restarts and `pi-roam plugin off` and `on`.
- After a change to the plugin code in the same folder, run `pi-roam plugin off andornaut.coordination-kit` and then
  `pi-roam plugin on andornaut.coordination-kit`, with `--pi NAME` for a named server. Tested on Pi Roam 1.11.0, this
  loads the new plugin code without a server restart. `pi-roam apply` does not, because Pi Roam ignores changes under
  `node_modules`. Other commands use a changed `dist/cli.js` on their next invocation, and each `wake stream` relay
  replaces itself on a timed poll, so those CLI changes need no plugin restart.
- The plugin also serves a private socket, with which the kit runs Pi Roam sessions:
  `<server data folder>/coordination-kit.sock`, mode `0600`. A connection sends one JSON line and
  gets one back, `{"ok": true, ...}` or `{"ok": false, "error"}`. Valid metadata is required for
  socket create/enable. Older kits, older plugins and existing sessions without valid metadata are refused.
  The requests are `create` (`project`, `folder`, `name`, required `workspaceRoot`, optional
  `projectFolder`, `model` and `thinking`; gives `session` and `deferred: true`), `enable` (`session`; completes
  deferred creation, idempotent across the implemented AgentKind state matrix), `list` (`sessions`;
  gives each `session`, `name` and `state`: `idle`, `working`, `archived` or `missing`, the name null
  for the last two), `name` (`session`, `name`), `move` (`session`, `folder`; from its next turn the
  session works in `folder`; same-root folder moves may continue, while cross-root moves are refused
  because metadata is authoritative at creation time), `archive` (`session`; stops a running turn first)
  and `restore` (`session`; can bring back an archived Pi Roam project with it, subject to the
  verification rules below).
  `create` validates the canonical root, creates a SessionWorkspace with model null, immediately writes
  and reads back pending metadata, and answers with `deferred: true`. Exact `deferred: true` is required
  and selects create, registry join, then enable. Absent, false, malformed and unknown replies are refused before
  join; no unknown-op reclassification occurs. Create and enable are serialized.
  Both live and archived sessions count as duplicate names in the selected target project. A duplicate
  observed by the check is refused before Project or Session creation. This prevents a later CLI attempt
  from second-creating after a pre-membership failure. An archived session blocks same-name recreation
  until permanent removal; archive is not permanent deletion. The archived-name block is distinct from
  best-effort pre-join cleanup.
  Root and duplicate checks are separate from Project or Session creation. Socket create/enable calls are
  serialized, but external Pi Roam writers can race the check-and-make sequence. The guards do not
  eliminate that race, and creation remains non-atomic.
  Operation deadlines and connection abort are best-effort cooperative cancellation. Arbitrary
  non-cooperative active work can still commit after its caller leaves, and a non-cooperative predecessor
  can leave the queue blocked. They do not provide complete cancellation.
  One plugin-owned Coordination Kit root thing/value per two-phase session workspace stores only the
  canonical `workspaceRoot` and `model`. A pending root's metadata `model` is non-null. Enabled root
  metadata has `model: null`. Socket enable uses present metadata and AgentKind state. Only trusted
  socket code makes the thing. Viewer receives read and Admin receives `markEnabled`. The thing has no
  public make, key or remote-query capability, and no upstream Pi Roam change is needed.
  For existing-project reuse, `create` selects a live Pi Roam project of that name below the Pi. The
  project keeps its own folder, and its confirmed root and machine are checked. Authoritative
  `workspaceRoot` guides reuse. Request `projectFolder` is used when creating a new project. The created
  session's `folder` must independently resolve to that root. Null, failed or mismatched roots never
  reuse a project. When no project is reused, creation uses `projectFolder`, an absolute path, else
  `folder`, one request at a time; the session opens in `folder`. Lookup errors propagate and refuse the
  request. A `projectFolder` that is not a nonempty absolute path is refused. `create` gives the session
  `model`, `MODEL` or `PROVIDER/MODEL`, else the project's default model, else the server's. It is refused
  when there is none, or when not exactly one provider offers `model`.
  Cross-root moves require manual removal and recreation at the destination root; see
  [move to another root](../guides/run-sessions.md#move-to-another-root). There is no `creationKey` or
  change to public list or session JSON, and existing sessions are not backfilled. The fail-closed
  metadata guarantee applies after enable succeeds.
- `enabledRoot` metadata preflight still refuses pending, missing or malformed metadata before mutation.
  After that preflight, automated socket restore may mutate before AgentKind liveness is verified. This
  accepted residual risk is not a zero-mutation or atomic restore guarantee.
  If AgentKind discovery or post-restore verification fails or ends, the original cause is returned with
  guidance for manual permanent removal, registry cleanup and recreation. No automatic re-archive occurs.
  Subsequent `list` and launch operations refuse an invalid restored session rather than reporting it
  healthy. A valid enabled restore succeeds. Manual Pi Roam restoration is likewise not atomic with
  verification.
- Creation is not atomic. Ordinary pre-join socket metadata or readback failure uses best-effort
  archive, not permanent deletion. A hard crash between the SessionWorkspace and metadata commits can
  leave an unregistered null-model orphan. No archive follows deferred join or uncertain join. Later
  unknown sessions do not automatically enable or retry. Post-join interruption requires manual
  permanent removal, registry cleanup and recreation; the socket never permanently deletes a session. See
  [manual recovery](../guides/run-sessions.md#recover-an-incomplete-pi-roam-session).
