# Messages

`msg send` stores the message before attempting to notify the recipient. A wake names senders and
asks the session to read its messages. It never includes the message text.

Send a message from one session.

```sh
coordination-kit msg send --to dashboard/builder --body-file note.md --link work:dashboard:dash-0017
```

In the receiving session, preview with `--peek`, then take the message. Once you've handled it,
close it using the actual ID from `msg list`.

```sh
coordination-kit msg list --peek
coordination-kit msg list
coordination-kit msg close 00000000-0000-4000-8000-000000000001
```

## Send a message

Choose a recipient for [`msg send`](commands.md#msg-send).

- **Role.** Use `--to PROJECT/ROLE` or `--to PROJECT` for the default role. The lead gets the message.
  If the lead isn't running, the first running session in `session list` order can take it.
- **Work item.** Use `--to PROJECT:WORK_ID` for an open item. The message follows the item to its
  running assignee, even if someone else already took the message. If the assignee stops, the item
  has no assignee or the item closes, the message goes to the owning role.
- **Session.** Add `--harness HARNESS` to either role address to wake only that session.
  The message waits for it even if another session leads. Any caller can use this option,
  including another session of the same role.

Each message reports `senderVerification`:

- `verified` when the sending session is a member of the sender role, and for the watchdog's own
  reports.
- `declared` for a `--from` sender without that session, such as a delivery runner, and for the
  operator. See [declared senders](../design/messages.md) for how a recipient weighs it.

`fromSession` is the [key](commands.md#sessions) of the session that sent a message, in the root it was sent from, null for
a `declared` sender without that session, the operator and the watchdog. `fromConversation` is the conversation that sent a `verified` message, null for a
`declared` one and for the watchdog. `fromRoot` is the root of the other workspace whose role `from`
is, null for a message from this root.

A body is valid UTF-8, nonempty, at most 1 MiB and matches no
[secret shape](store.md#message-lifecycle).

### Messages to another workspace

An address of a project that the sender's root does not have finds its [workspace](commands.md#root) by itself.
`msg send --to ADDRESS` then stores the message in the store of that root, on the same machine, and attempts the wake
there under that root's registry and [wake pause](commands.md#wake-pause). Nothing checks the sender. A project
that several workspaces have is `project-ambiguous`, also from inside one of them or with `--workspace`.

- From a registered session, the sender is the role and root that the session has, whatever root the command names: the
  target stores `from` as the reserved `coordination-kit/workspace` with `fromAddress`, `fromSession` and `fromRoot`
  beside it, so no reader there takes the role for one of its own. `msg list` and `msg show` print
  `From: ADDRESS (HARNESS) in PATH` and the reply command, and JSON gives `from`, `fromSession` and
  `fromRoot`. The message is `declared`.
- Without a session variable the sender is the operator, with no root.
- A session whose role cannot be found, also because the registry of its own root is unreadable, sends as a
  [session without a role](#sessions-without-a-role).
- A root that `--workspace` or `COORDINATION_KIT_WORKSPACE` gives, or that the working directory lies in, must have a configuration
  that can be read, else the send is `workspace-missing` or `workspace-unreadable`: the address could be of that root.
  So is a send from a Git checkout of no known workspace while a recorded one cannot be read: it could have the checkout.
- When the configuration of some other recorded workspace cannot be read, a send to another workspace prints a warning
  that names it on stderr, and the refusal of an address that none has names it too.
- `--key`, `--body-file` and `--fyi` work as within a root; a key is the sender's own in its root,
  by the root's resolved path. With `--from`, a `PROJECT:WORK_ID` recipient or a `work` link the address must be of the
  sender's root.
- A configuration this version cannot read is `workspace-unreadable`, with the fixed configuration
  filename, the problem and the restore action. An invalid registry, a broken store or journal chain,
  a corrupt journal, or a session of an unconfigured role maps to `workspace-unreadable` with the path
  and problem. These permanent mappings do not include generic I/O failures, which pass through
  unchanged under [exit status](#exit-status). Nothing is stored.

With [`"kit": "path"`](configuration.md#the-kit-that-runs) there, a Codex wake names `coordination-kit`. Otherwise it names that root's installed `node_modules/@andornaut/coordination-kit` when it
has one, else the sender's own CLI.

### Sessions without a role

An agent session that the user opened outside the kit, or that has the session variables of two harnesses, has no role in
any registry. It can send messages, but not list or close them, take work or ask questions. It
never counts as the operator, so its message does not read as the user's.

JSON gives `from` as `coordination-kit/workspace`, `fromSession` as null and `fromRoot` as the root it was sent from, or null
outside a root. The text reads `From: session without a known role in PATH`, or without the path. There is no reply command,
because the session has no address, and `msg send` tells it so. [`session join ADDRESS`](commands.md#session-join) gives it
one.

### Messages for information only

`msg send --fyi` sends a message that the recipient has to know but needs no action, such as a completed delivery. It goes to any
addressee and takes the other options of a send. It wakes nobody and does not count as waiting: not
for a wake, a start announcement, a wake failure report, `session join` or the `unread` of `status`.
The next `msg list` shows it, marked, and closes it in the same transaction; `--peek` does not
close it. Until then it is an open message, which `project remove` reports.

### Message keys

`--key KEY` makes a send safe to retry. A key is 1 to 256 characters from `A-Z`, `a-z`, `0-9` and
`.`, `_`, `:`, `-`. The message ID is the UUIDv5, in the URL namespace, of
`coordination-kit:msg:SENDER:KEY`, where `SENDER` is the sender's role address; from another
workspace it is the JSON array `["ROOT","ADDRESS"]` for a session, with the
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
or key, no `--to` and an unreadable `--body-file`; 3 for a refusal, including
the permanent `workspace-unreadable` mappings above; and 1 for generic I/O or a transient failure
before the message is stored. `journal-busy` and `registry-unavailable` are transient exit 1 failures,
which a retry may clear. A wake that fails after that does not change the exit status: `wake.status`
is `failed`.

The refusal codes for exit 3 include:

| Code                         | Cause                                                                     |
| ---------------------------- | ------------------------------------------------------------------------- |
| `recipient-unknown`          | `--to` names an unknown project or role.                                  |
| `work-not-open`              | `--to PROJECT:WORK_ID` names an item without an open work file.           |
| `project-unknown`            | `--to PROJECT:WORK_ID` names a project that is not configured.            |
| `owner-unresolved`           | The `role` in that item's work file names no role of its project.         |
| `session-missing`            | The role has no session of `--harness`.                                   |
| `sender-invalid`             | `--from` names a reserved identity, or no configured role of its project. |
| `id-conflict`                | The key's message ID is stored for another recipient or sender.           |
| `empty-body`                 | The body file is empty.                                                   |
| `text-encoding-invalid`      | The body file is not valid UTF-8.                                         |
| `body-too-large`             | The body is larger than 1 MiB.                                            |
| `body-secret`                | The body matches a secret shape.                                          |
| `link-invalid`               | A link kind or reference is malformed.                                    |
| `registry-role-unconfigured` | The registry has an address the configuration no longer declares.         |
| `project-ambiguous`          | Several workspaces have the project of `--to`; rename it in one.          |
| `workspace-missing`          | The root of the command has no configuration.                             |
| `workspace-unreadable`       | Invalid configuration or registry, broken store, or unconfigured role.    |

A runner without a session sends as its own address, configured or not:

```sh
coordination-kit --workspace /path/to/workspace msg send --from release-runner \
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
untaken message may be closed too. A taken message stays with its session while that session runs, unless it is to an item
that a running session has; track a wait in the work item or question it depends on. [`session remove`](commands.md#session-remove) closes the open messages sent to the removed
session alone and returns the ones it had taken to `sent`, waking a running session of the role.

`msg close` takes several IDs and closes them all, or none if any of them cannot be closed.

## Record a user decision

When a message asks for an action that needs the user's decision, take it with `msg list`,
record the prompt and choices in a question, then record the user's exact
answer. Close the message after acting within that answer, or after recording the decline.

```sh
coordination-kit question open "$question_id" --text "$displayed_prompt" \
  --option "$first_choice" --option "$second_choice"
coordination-kit question answer "$question_id" --text "$user_reply"
coordination-kit msg close "$message_id"
```

A question can have several lines, but an answer is one line. `--text-file FILE` instead of `--text` reads either
[from a file](commands.md#text-from-a-file).

An answer wakes each session of the role that has messages offered to it.

## Wake notices

`msg send` wakes the role. A wake outcome never changes message state. A send with `--harness`
wakes that session alone; any other wakes each session of the role that has messages offered to
it, the session that has the item or the lead for the new message; see [wakes](store.md#wakes). A wake for a
Claude, Grok, Pi, Pi Roam or Vibe session writes its [wake file](#wake-files), which the
[wake service](#announcing-a-wake) announces. A wake for a Codex session goes
through the Codex control socket: it steers a running turn, else it adds one input to the
conversation's queue. Both carry the same notice, text format
`action-v6`. It gives the number of messages waiting for the session and up to three of their senders,
a role of another workspace by its address there, and never message text. It then names the exact
command: `node`, the CLI path and `--workspace`, quoted for a shell. When the senders cannot be read, the
notice starts at `run`.
A caller without a CLI path names the installed `coordination-kit` command.

```text
Coordination Kit notice: 2 messages from dashboard/builder and ops. Run `node /srv/ws/node_modules/@andornaut/coordination-kit/dist/cli.js --workspace /srv/ws msg list`, act on requests within your authority and ask the user only for their decisions.
```

A stopped session's messages wait. `session start` and `session restart` wake each session that they start or keep
for them, and a Claude, Grok, Pi, Pi Roam or Vibe session also gets them when it [connects](#announcing-a-wake).
When the connection of a Pi Roam session ends, as after an archive on its page, the messages wake another running
session of the role.

A Codex claim records the command and the senders with the format, and its wake sends those exact bytes, so
an open claim still reads after the CLI path or root changes.

The send reports its attempt as `wake.status`: `accepted`, `refused`, `failed` or `ambiguous`;
`coalesced` when an outstanding wake to the session already covers the message's sender; or `none`
when no wake is due. Of several sessions woken, it reports the first accepted wake, else the last
attempted. A sender the outstanding wake
does not cover gets a new wake, so an accepted wake that never reached the conversation, or whose turn failed, holds back
only further messages from the senders it covers, and those for 10 minutes.
A refused wake leaves the messages open. [Wakes](store.md#wakes) gives the conditions,
guards and outcomes, and repeated failed or refused wakes send one
[wake failure report](store.md#wake-failure-reports). `msg show ID` shows the
latest outcome and reason. As text, the send says when no wake service answered and what to do.

## Wake files

A wake file tells a Claude, Grok, Pi, Pi Roam or Vibe session that messages wait, without carrying them. Each session has
one, `.coordination-kit/wake/<name>.json` in the [state directory](configuration.md#state), named
after the session, so the session `dashboard-builder` uses `wake/dashboard-builder.json`.

```json
{ "schema": 2, "seq": 1798459200003, "session": "dashboard-builder", "count": 2 }
```

`seq` starts above the time of the first write in milliseconds and increases by one per write, so a file that was
removed or broken gets a higher one than before.
`count` is the number of messages offered to the session that its next `msg list` takes.
The file is replaced atomically under a per-session lock. A file that
cannot be read is refused, and the wake fails. Because the file is keyed by the session's name, it stays through a new
conversation. [session remove](commands.md#session-remove) removes it.

## Announcing a wake

Each running Claude, Grok, Pi, Pi Roam or Vibe session has a connection to the user's [wake service](service.md). The service runs
[`wake next`](commands.md#wake-next) of the workspace's kit when the connection opens, and when the registry, the
session's wake file or the [pause](commands.md#wake-pause) changes. A run announces a wake when:

- the `seq` of the wake file is higher than the last one it handled for this session. Several increases before a run are
  one wake;
- messages offered to the session still wait. A session that already read them gets no wake;
- wakes are not paused. The wake goes out after `wake resume`.

The next wake within a minute after the first run of a connection is not announced when only messages that the first
run announced wait: it can be the retry of a `session start`.

The first run of a connection announces what waits, once: with the wake file's `seq`, or 0 without a wake file, as when
the first message came before the session connected. So does the first run after a rename, or after a removal and a join.
When the senders cannot be read, the wake is announced without them. After the first run a broken wake file
announces nothing; the next wake replaces it.

A run finds the session by its conversation each time, so a later join, a rename and a `/clear` need no new connection. A Claude
session keeps its launch ID after a `/clear`; the run follows the [clear chain](registry.md#clear-chain), and the
transcripts for a `/clear` that no command [recorded yet](store.md#rebind-after-clear).

The wake file advances before the kit checks the [wake service](service.md#compatibility). If the service is
unreachable or incompatible, the wake is `refused` with `wake-service-unreachable` or `wake-service-incompatible`.
The service announces pending wakes when the client reconnects.

### Connection file

A run records who holds the session's connection in `.coordination-kit/wake/<name>.connection.json`. The last run
of a Grok, Pi, Pi Roam or Vibe session, after its client left, removes it; that of a Claude session stays and shows that it stopped. While the recorded process lives, the session [runs](commands.md#sessions),
also while the service is stopped.

```json
{
  "schema": 1,
  "session": "dashboard-builder",
  "address": "dashboard/builder",
  "conversation": "UUID",
  "id": "UUID",
  "client": { "pid": 4242, "startTime": "123456", "cwd": "/srv/dashboard" }
}
```

`client` is Claude's connector, Grok's companion, the Pi process, the Pi Roam server or Vibe's relay, and `id` is the service's name for the connection.
One process serves a session. A second one, for example after the user resumed an older conversation of the session,
gets no wakes until the first has ended. A broken file is written again by the next run. After a restart of the service, the same process takes over from its earlier
connection.

## Claude connector

Claude Code takes a channel only from an MCP server that it starts itself. So each Claude session has a small one,
`dist/connect.js`, which does nothing but hold the connection and pass on the notices. `session start` configures it. For a
session that you start yourself, add it to the MCP configuration, as in the
[channel configuration example](https://github.com/andornaut/coordination-kit/blob/main/examples/claude-channel.mcp.json):

```json
{
  "mcpServers": {
    "coordination-kit": {
      "command": "node",
      "args": [
        "/absolute/path/to/workspace/node_modules/@andornaut/coordination-kit/dist/connect.js",
        "/absolute/path/to/workspace"
      ]
    }
  }
}
```

The server identifies itself as `coordination-kit`; Claude Code labels the channel by its key in the MCP configuration.
Its MCP instructions, which survive `/clear`, say that each event is a wake, and name the same command as the
[notice](#wake-notices). Each wake is one notification with the notice and `meta` `{"kind":"wake","seq":"N"}`. A session
reads its MCP configuration only at launch, and `/mcp` reconnect starts the same command again. The process keeps the
code it started with, but every decision is made by `wake next`, which is the installed one.

### Held wakes

With `--hold-in DIR` after the root, repeatable, no wake is announced while the working directory of the Claude process
is one of the directories, compared as resolved paths, or cannot be read. The run repeats every second until the wake
goes out. A held wake stays outstanding while its messages wait, and is no problem in `status`.

## Vibe relay

Vibe's window runs its app server as a child process and exchanges JSON lines with it. `session start` names
`dist/vibe.js` as that server. This relay starts the real `vibe-app-server`, passes everything on unchanged, holds the
connection to the wake service, and adds a request of its own for each notice. An idle session starts a turn, and a
running turn gets the notice at its next step. A draft stays, and an open question or approval is answered first.

- The relay connects only while the window shows the session's conversation, or one that a `/clear` of it started. While
  another conversation is open, `status` has the problem `session-not-connected` and the messages wait for the return.
- It needs `python3` and `vibe-app-server` beside the real file of `vibe`, as `uv tool install` puts them. Without them, or
  when Vibe's launcher changed, Vibe starts without the relay, and the session reads its messages with `msg list`.
- When Vibe's app server speaks an unknown protocol or refuses a request of the relay, the wakes of that Vibe end, and
  the relay only passes on what it gets.
- When the relay or the app server ends, the window cannot go on. `status` reports the session as `blocked`, and
  `session start` opens the conversation again. An unfinished turn and a draft are lost.
- It writes no log or file. It keeps the code that it started with until the session restarts. It takes 64 to 80 MB of memory.

A Vibe that the user opened has no relay and gets no wakes.

## Grok companion

No hook of Grok Build wakes an idle session. So `session start` runs `dist/grok.js` beside Grok in the same pane. This
companion holds the connection to the wake service. For each notice it opens a second Grok window on the same
conversation, unseen, with the notice as its launch argument, and ends it 2 seconds after Grok lists it. Grok queues the
notice: it starts a turn in an idle session, and else comes after the running turn and any open question. A draft stays. The kit presses no
key in Grok.

- The window and the second one share a leader, Grok's background process, with a socket of its own for the session:
  `~/.grok/leader-kit-ID8-START.sock`.
- The second window runs in a tmux server of its own, named `coordination-kit-grok-PID-N`, and not in yours. It ends itself after 30
  seconds when the companion cannot. Each of the two then removes the socket file of that server, which tmux leaves.
- The companion is connected only while the window has exactly one conversation open, as `~/.grok/active_sessions.json`
  says. After `/new` the window has two, so no message wakes it until `session restart`. After `/fork` the
  companion follows to the new one.
- When Grok does not list the second window within 10 seconds, as when another model or effort was chosen for all
  sessions, the notice was not sent and the wakes of that window end until `session restart`.
- The companion reads `active_sessions.json` and writes no log or file. It ends with the window, and keeps the code that it
  started with until then. It takes about 50 MB of memory, and the leader about 110 MB.

In these cases `status` reports `session-not-connected`, and the messages wait for `msg list`. A Grok that the user
opened has no companion and gets no wakes. The wakes are tested on Linux with a stand-in for the model, and not yet with
a real one. macOS is untested.

## Pi and Pi Roam

The Pi extension and the Pi Roam plugin connect to the service themselves. They put each notice in front of the session
as a user message, which starts a turn when the session is idle and steers a running one, so the agent sees it at its
next step. Pi takes none during `/compact` and `/tree`, so its extension sends the notice after them.

- Pi: the extension at `harness extension pi` opens a connection for the current session at each
  session start and closes it at its end. After `/new` it passes every conversation the Pi process left by `/new`, so the
  role session moves to the new conversation also when two `/new` follow each other at once, and gets its startup
  instructions there. A
  `/resume` of a conversation that the process left by `/new` moves the session back to it, without instructions. A
  fork, any other resume and a new Pi process start no move: the forked conversation is no session until it
  joins. The extension sets `COORDINATION_KIT_PI_SESSION_ID`, the current conversation, for every program that Pi or a
  subagent in its process starts. Load it with `--extension`, as `session start` does: a subagent loads the extensions of Pi's
  settings too, and this one would then name the subagent.
- Pi Roam: the Coordination Kit plugin runs in the Pi Roam server. Its worker part
  gives every program of a session `PI_ROAM_SESSION_ID`, the Roam session ID. Its server part serves
  every root that its sessions are in. A session's root is the nearest folder, at or above the session's
  folder, that holds a `coordination-kit.json`, or the
  [known workspace](configuration.md#one-workspace-per-project) that has the Git checkout there. A linked Git worktree counts as its primary checkout. A session without one, or on another machine, is
  left alone. A root lookup failure skips that session for the moment and is reported once per continuous
  failure. So [`session join`](commands.md#session-join) moves a session that was made by hand, for example with
  Pi Roam's default scratch folder, to its project's folder. It does not move a
  session that also has a role in the workspace of its folder: a session belongs to one workspace, and a second one can
  get no connection for it. Every 5 seconds the plugin looks at its sessions and roots, reads [`session list`](commands.md#session-list) of a
  root whose registry changed, and keeps one connection per `pi-roam` session of the root that exists on the server and is not archived. Servers that share a
  root each connect only their own sessions. A session with a connection stays with its root when it moves to another folder,
  until the server restarts. A
  session that leaves the registry, is archived or is removed loses its connection, so it counts as
  stopped: its wakes are refused and [`session remove`](commands.md#session-remove) works. It is connected
  again when it is restored. A session whose worker only ended after idling keeps its connection. A
  session whose name or join time changes, by a rename or by a removal and a join, gets a new connection.
  Each wake goes to the session with the request ID `SESSION:SEQ:START`, START being the time in
  milliseconds at which its connection was made: a retry is placed once, and a new connection places the wake
  it announces again while messages wait, as after a restore or a server restart. A start without a
  wake file announces seq 0, so a session's first message, sent before it was connected, has
  `SESSION:0:START`. A try to place a wake fails when Pi Roam refuses it or does not answer in 30
  seconds. After five failed tries the plugin reports it and ends that connection, and the next look
  after a delay opens it again: 30 seconds, doubling with each failure in a row up to 10 minutes.
  The new connection announces the wake again while its messages wait.
- The plugin runs [the kit of the root](configuration.md#the-kit-that-runs), the CLI in its own `node_modules` or the user's
  command, and refuses a root without it. It
  runs nothing of a root whose `.coordination-kit/registry.json` has the ID of none of the server's unarchived sessions
  in that root, or lies behind a symbolic link. When `session list` of a root fails, the
  plugin reports it once, keeps the connections it has, and tries that root again after the same delays, while it serves
  the others. A root that disappears loses its connections.
- One Roam server serves all workspaces with one plugin installed from
  `git:github.com/andornaut/coordination-kit@vX.Y.Z`. Pi Roam refuses a plugin name that two sources claim, so remove
  an earlier folder or other source before installing this one. Follow
  [Set up Pi Roam](../guides/run-sessions.md#set-up-pi-roam) to find the latest tag, install it and move to a new one.
  The installation lasts over server restarts and `pi-roam plugin off` and `on`. Each workspace runs its own
  kit or the user's command; update that separately.
- The plugin also serves a private socket, with which the kit runs Pi Roam sessions:
  `<server data folder>/coordination-kit.sock`, mode `0600`. The system allows its path at most 107 bytes, on macOS 103.
  A connection sends one JSON line and gets one back,
  `{"ok": true, ...}` or `{"ok": false, "error"}`, each with the plugin's `version` and `protocol`, now 1. The kit
  refuses a plugin with another `protocol`. The request's `op` is `create` (`project`, `folder`, `name`, optional
  `projectFolder`, `model` and `thinking`; gives `session`), `defaults` (`project`, `folder`, optional `model` and
  `thinking`; sets them in the Session defaults of the workspace's Pi Roam project), `list` (`sessions`; gives each
  `session`, `name` and `state`: `idle`, `working`, `archived` or `missing`, the name null for the last two, and for a live one `asks`, whether a request of its tools waits for the user), `name`
  (`session`, `name`), `move` (`session`, `folder`; from its next turn the session works in `folder`, unless its folder
  exists in the same workspace; refused when its folder is in another workspace whose registry has the session), `archive`
  (`session`, optional `ifIdle`; stops a running turn first, or with `ifIdle` leaves a working session as it is; gives
  `archived`, and `interrupted`, whether a turn ran), `restore` (`session`; can bring back an archived Pi Roam project with it),
  `project` (`project`, `folder`, `from`; gives the Pi Roam project whose folder is `from` the folder `folder` and the
  name `project`, after a move or rename of the workspace, and answers `found`, whether a project has them now; refused
  when several have the folder `from`, or when that is another folder and still a workspace) or
  `review` (`prompt`, `schema`, optional `model` and `thinking`; calls the model once, in a session that is then removed, and gives its
  `report` in the form of the JSON schema `schema`). The end of the connection cancels a `review`.
  `create` reuses the live Pi Roam project of that name below the Pi only when successful lookups of the project's
  folder and `projectFolder` produce matching, non-null real workspace roots, and the project keeps its folder. Null on
  either side never reuses a project. Different roots or confirmed absence follow the new-project path in
  `projectFolder`, an absolute path, else in `folder`, one request at a time; the session opens in `folder`. Lookup
  errors propagate and refuse the request. A `projectFolder` that is not a nonempty absolute path is refused. `create`
  gives the session `model`, `MODEL` or `PROVIDER/MODEL`, else the project's default model, else the server's. It is
  refused when there is none, or when not exactly one provider offers `model`. The session's level is `thinking`, else
  that of the default model, else `medium`.
