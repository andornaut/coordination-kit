# Commands

Coordination Kit follows the shared [CLI principles](cli.md): one grammar, the same global
options, output and error format, and one vocabulary across the kits.

`coordination-kit --help` shows examples and the topics. `coordination-kit help work` lists a
topic's verbs, and `coordination-kit help work list` or `coordination-kit work list --help` prints
one command's syntax. `--help` or `-h` anywhere before `--` prints the help of the command or topic
the other words name. A missing command, a topic without its verb and an unknown command word are
usage errors that name the problem and the help to read; an unknown verb also lists the topic's verbs.

## Usage

The `@andornaut/coordination-kit` package exposes the CLI as `dist/cli.js`. It uses Git and
`flock`, and `gh` for the optional CI wait of [work close](#work-close).

### Global options

Every command accepts these options once each, anywhere before `--`. `--root` and `--format` take
their value as `--NAME VALUE` or `--NAME=VALUE`.

| Option                | Meaning                                                                                             |
| --------------------- | --------------------------------------------------------------------------------------------------- |
| `--root DIR`          | The root, else a nonempty `COORDINATION_KIT_ROOT`, else the working directory.                      |
| `--format json\|text` | JSON by default, but text for `msg inbox` and `msg close`. `status` and `work list` also have text. |
| `-h`, `--help`        | The help of the command or topic the other words name.                                              |
| `--version [--json]`  | The version; with `--json` or `--format json`, `{schema, version, interface, distSha256}`.          |

`--format` takes only `json` or `text`; any other value, and `text` for a command without a text
form, is a usage error. `help [WORDS...]` prints the help the words name.

### Root

Every command reads one root: the directory holding `coordination-kit.json`, chosen by `--root`.
App files come from each app's configured [path](configuration.md#apps-and-crews) under the root.

### Identity

The caller is the calling session in the [registry](registry.md): the session whose harness and
conversation are `CLAUDE_CODE_SESSION_ID` on Claude, `CODEX_THREAD_ID` on Codex, `PI_SESSION_ID`
on Pi or `PI_ROAM_SESSION_ID` on Pi Roam. It acts for its crew. A Claude subagent shares its parent's session ID. A Codex child thread acts as its nearest
spawn ancestor registered on Codex, as its rollout under `$CODEX_HOME/sessions` (default
`~/.codex/sessions`) records it. A Claude conversation that no session has, whose transcript proves
its `/clear` from a session's conversation, is that session: its first command records the new
conversation. A plain shell, with no such variable set, is the operator, recorded as the reserved
identity `coordination-kit/operator`. No command takes an identity flag.

- Writes are attributed to the actual caller. A session caller must own what it changes
  (`not-owner`, `not-recipient`); the operator may act on any record.
- `crew join`, `msg inbox`, `question open` and `wake serve`
  need a session and refuse a plain shell with `session-required`.
- A session that matches no registered session is `caller-unbound`. With two session variables
  set, the caller is `caller-ambiguous`.
- Read-only commands need no identity.

Pi gives each command of its bash tool `PI_SESSION_ID`; the Coordination Kit plugin gives each
command of a Pi Roam session's bash tool `PI_ROAM_SESSION_ID`.

Vibe's `VIBE_SESSION=1` identifies the Mistral harness only. A Vibe caller needs an active
marker matching its live `vibe-rs` ancestor, conversation, crew and checkout. Unverified callers
are `caller-unbound`; a simultaneous Claude or Codex session ID is `caller-ambiguous`. A wake whose
target is a Mistral session, or a Claude session without a wake server, is `refused` with
`manual-inbox-required` when the other guards clear. Pending messages
remain in the inbox. AI review runs only from Claude and Codex: another harness is refused with
`ai-review-harness-unsupported`.

`msg send --from ADDRESS` is the one command that names its sender; see [msg send](#msg-send).

### Addresses

An address is `APP` or `APP/CREW`. `APP` means every crew of the app, including crews added to its
configuration later; `APP/CREW` means that one crew. A single-crew app has one unnamed crew,
addressed and stored as `APP`, so `APP/CREW` is refused for it. Where a value must name exactly one
crew (`msg send --to` and `--from`, `crew join`, a work file's `crew` and
`work new --crew`), `APP` of an app with several crews is refused: `msg send --to` and `crew join`
refuse it with `crew-ambiguous`, and `msg send --from` with `sender-invalid`.
`msg send --to APP --default-crew` and `crew join APP --default-crew` name the app's
[default crew](configuration.md#apps-and-crews), which for a single-crew app is its only crew;
`--default-crew` with `APP/CREW` is a usage error. App IDs and crew names are slugs; see
[apps and crews](configuration.md#apps-and-crews). A malformed address, including `APP/*`, is a
usage error (exit 2); a well-formed one that names no configured crew is a refusal (exit 3,
`address-unknown` where the command has no more specific code). The exceptions are `msg send --from`
and `msg history`, which take the address of an app the configuration does not declare as a
declared sender label.

A work item is `APP:WORK_ID`, or `WORK_ID` alone for the app holding the working directory, else the
only app. Every work reference takes this form: the item of a `work` verb, `--work`, `--depends-on`,
`--parent`, `--dependency` and `--replacement`. A hold target
always names the app, because a bare slug is an address. A work file's `crew` and `work new --crew` are
addresses of the item's app.

### Durations

An option that takes a length of time takes a whole number with a unit, `ms`, `s`, `m` or `h`,
such as `30s`, `15m` or `2h`, or `0`. Any other value is a usage error.

### Output and exit status

Commands print one JSON object on stdout, whose first key is `schema`, with three exceptions: the text
forms, which [msg inbox](#msg-inbox) and [msg close](#msg-close) print by default and `status` and
`work list` print with `--format text`; [work file](#work-file), which prints a work file's path; and `--version` without `--json`, which prints the
version. Validation results, from [check](#check) and [crew check](#crew-check), report
`{schema, ok, problems, warnings}` plus their own facts. `problems` and `warnings` are lists of
`{code, message, path?, line?, subject?}`: `subject` is the app or address concerned, `path` is
relative to that app's directory, or to the root without a subject, and `line` is 1-based. A
problem fails the result and a warning does not. Every command follows one exit status rule:

| Exit | Meaning                                                                                      | Stderr                                                                       |
| ---- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 0    | Success.                                                                                     | Nothing.                                                                     |
| 1    | Problems reported in the command's stdout report.                                            | Nothing.                                                                     |
| 1    | Unexpected or transient: an I/O, lock, Git or validation failure, or a transient code below. | `coordination-kit: MESSAGE`, or `coordination-kit: CODE[: REASON]`.          |
| 2    | A usage error: bad arguments, a malformed address, an unknown option.                        | `coordination-kit: MESSAGE` and `Hint: run coordination-kit COMMAND --help`. |
| 3    | A refusal: the command will not do this as asked.                                            | Exactly one line, a JSON object `{"error":CODE}`.                            |

Commands whose normal result can be negative print their report and exit 1 with nothing on
stderr: [check](#check) and [crew check](#crew-check) with problems,
[work review](#work-review) with findings or `needs-decision`,
[work close](#work-close) with CI runs that have not passed, and
[work sync](#work-sync) with conflicting or invalid items, and each
[work transition](#sync-after-a-transition) whose sync needs handling. [status](#status) exits 0 whenever it prints a report and
marks a partial one with `complete: false`. Retry only a transient exit 1, which prints on stderr. A refusal line may add
`reason`, a short hint such as `{"error":"session-unknown","reason":"nobody"}`; `question answer`
also adds `pending`, `app retire` adds `app` and `blockers`, and `msg close` of several messages adds
the `id` of the one that failed.

These codes are transient and exit 1 rather than 3:

| Code                                            | Cause                                                                     |
| ----------------------------------------------- | ------------------------------------------------------------------------- |
| `journal-busy`                                  | The store is locked by another writer.                                    |
| `registry-unavailable`, `registry-conflict`     | The registry cannot be read, or changed during the command.               |
| `app-git-failed`                                | Git could not read an app's checkout; `reason` names the failure.         |
| `config-conflict`                               | `coordination-kit.json` changed during a rename or `app retire`.          |
| `forge-cli-unavailable`, `forge-request-failed` | The forge CLI is missing or its request failed.                           |
| `work-remote-unreachable`                       | `work sync` could not reach the remote.                                   |
| `work-push-unconfirmed`                         | The journal branch kept moving while `work sync` pushed.                  |
| `status-incomplete`                             | A source of `work list` was unavailable; the report on stdout is partial. |
| `ai-review-provider-failure`                    | The reviewer could not be run.                                            |

Every other refusal code exits 3. Besides each command's own codes, any command may refuse with
`config-missing` (the root has no `coordination-kit.json`; `reason` is its expected path),
`config-invalid` (it does not parse or validate), `registry-invalid`, `registry-crew-unconfigured`, `app-unavailable`
(an app's directory is missing or outside its checkout), `address-unknown`, `app-unknown`,
`crew-unregistered` or `app-primary-root-required`. The `reason` of `config-invalid` and
`registry-invalid` lists each problem, such as `/apps/sample/path: is required`, separated by
semicolons.

Options parse strictly. An unknown option, a missing or blank value, an extra positional argument
or a single-value option given twice is a usage error. Only options shown with `...` repeat.

`--version` prints the version. In `{"schema":1,"version":V,"interface":N,"distSha256":H}`, `N` is the
[interface](#interface) and `H` the sha256 of the running `dist/cli.js`, or 0 and 64 zeros from
source.

### Interface

`interface` of `--version --json`, the same number as `coordinationKitInterface` of the package's
`package.json`, counts the incompatible changes to what Delivery Kit and Workspace Kit use. They
accept a Coordination Kit by it, not by its version. It is `1` and covers the following, where a
command without another note exits 0 and prints JSON, with its `schema`, by default:

- The start of the CLI: `dist/cli.js` run with `node`, the package's `bin` entry, `--root`,
  `COORDINATION_KIT_ROOT` and the [operator](#identity) as the caller without a harness variable.
- The [exit statuses](#output-and-exit-status), and a refusal's `{"error": CODE}` as the last line
  of stderr, with a `CODE` of lower-case letters, digits and hyphens, at most 64.
- `coordination-kit.json` [schema 3](configuration.md).
- `--version --json`: `version`, `interface`.
- [crew list](#crew-list): `revision`, `root`, `stateDir`, `codexControlSocket`; of `apps`, `app`,
  `name`, `path`, `instructions`; of `crews`, `address`, `app`, `base`, `cwd`, `codexNativeCwd`,
  `claudeLaunchCwd`, `instructions` and `sessions`, with `name`, `harness`, `conversation`, `lead`,
  `clearedFrom`, `codexResetFrom`, `frontend`.
- [crew check](#crew-check), exit 0 or 1: `ok`, `revision`, `problems`, `warnings`; of `sessions`,
  `name`, `crew`, `harness`, `conversation`, `exists`, `running`, `socket`, `items`, `lost`.
- [crew join](#crew-join) with `--harness` and `--conversation`, also for a member: `crew`,
  `session` with `name`, `harness` and `conversation`, `items`, `lost`.
- [session rebind](#session-rebind): `harness`, `session`, `crew`, `conversation`, `bound`,
  `duplicate`, `registry`, `replaced`.
- [check](#check), exit 0 or 1: `ok`, `problems`, `warnings`.
- Each problem and warning of `check` and `crew check`: `code`, `message` and the optional `path`,
  `line` and `subject`.
- [status](#status): `root`, `filters`, `store` with `status` (`available`, `absent` or
  `unavailable`) and, when `unavailable`, `reason`, `complete`, `wakes`; `crew` of
  `pendingQuestions`; `crew` and `scope` of `activeHolds`; `to` of `unread`; `session` of
  `staleServers`.
- [question list](#question-list) with `--state pending`: `id`, `crew`, `session`, `state` of
  `questions`.
- [wake pause](#wake-pause) and [wake resume](#wake-resume): `paused`.
- [msg send](#msg-send) with `--from`, `--to`, `--default-crew`, `--session`, `--key` and
  `--body-file`: `duplicate`, `id`, `state` and `senderVerification` of `message`, `status` of
  `wake`, and the [message ID a key gives](messages.md#message-keys).
- [harness extension](#harness-extension): one absolute path as text.
- [wake serve](#wake-serve) as a stdio server.
- The requests and replies of the Pi Roam plugin's socket, in [messages](messages.md#pi-wake-relay).

New fields, commands, options and refusal codes do not change the number.

## Setup

### init

```text
coordination-kit init [--app ID] [--name NAME] [--short SHORT] [--crew CREW ...]
```

Sets up the primary checkout as a standalone root with one app: writes `coordination-kit.json` with one app at
`.` (its ID from `--app`, else the checkout directory name; several crews from `--crew`, the
first as `defaultCrew`, else a single-crew app). Supply `--short` for an ID over eight characters
and `--name` for an ID over 32 characters; see [app name limits](configuration.md#apps-and-crews).
It creates `docs/work/`, and prints
the `defaultCrew`, the `crew join` command for each crew and a `work list` command in
`scaffold.next`, spelled with the running CLI entry and the absolute root. Unless the root `AGENTS.md` is tracked,
it writes a managed `coordination-kit: standalone` section there and, when Git does not already
ignore the file, appends `/AGENTS.md` to `.git/info/exclude`. `scaffold.instructions` reports
`{action, content, path}`, where `action` is `create`, `update`, `preserve` or
`preserve-tracked`, and `scaffold.localExclude` is the exclude file it appended to, or `null`.
With several crews it also writes placeholder [crew instructions](configuration.md#instructions)
`docs/crews/<crew>.md`, in the default instructions root, for each crew that has none; a
single-crew app gets none. `scaffold.crewInstructions` lists each file as
`{crew, path, action}`, where `action` is `create` or `preserve`; an existing file is never
changed. The managed section has one line per installed kit with its purpose, from its package
`description`, and its exact command prefix: Coordination Kit as `node <entry> --root <root>` with
the running CLI entry and the absolute root, and Delivery Kit when its package is installed beside
this one, because a shell function such as `ck` does not persist between an agent's commands. It
names `crew join`, says that a restart or a compacted context needs no new join, gives the order of
the `work` commands and what `msg inbox`, `--peek` and `msg close` do, and states the rules that need
judgement: act within the approved scope, keep to the user's standing approvals and do not ask again
for what they cover; do a low-risk, reversible peer request within that scope and report it; ask the
user when the scope is unclear or no standing approval covers a consequential action; changes
without a work item, the user's own included, are normal, so build on commits and leave uncommitted
changes you did not make alone; use a work item only when work gets its own branch, goes to another
agent or must survive a restart; work on an item in its own worktree; message only when someone must
act, or with `--fyi`; leave the questions and holds of other crews to them; and message another
workspace with `msg send --workspace`. Each [crew join](#crew-join) refreshes an existing section,
so it follows a kit upgrade without rerunning `init`.

In a root whose `coordination-kit.json` already has several apps, `init` leaves the configuration
alone and writes the same section to the `AGENTS.md` of the root and of each app's checkout, under
the rules above for each file and that checkout's own `.git/info/exclude`. Apps that share a
checkout, an app inside the root's checkout included, share one section, which names all their
crews; the root's names the crews of the app at `.` and of any app inside it. The Coordination Kit
command carries the workspace's `--root`, and Delivery Kit and Workspace Kit each have a line, as
`node <path> --root <root> COMMAND`, when installed in the root's `node_modules`; an app's section
names Delivery Kit only when its checkout has a `delivery-kit.json`. The output is
`{apps, configFile, duplicate: true, registryFile, revision, instructions, unavailable}`:
`instructions` lists each file as `{apps, action, content, path, localExclude}`, and `unavailable`
each app whose checkout cannot be read as `{app, reason}`, with `app-path-missing` or
`app-checkout-unavailable`; nothing is written there. The options `--app`, `--name`, `--short` and
`--crew` set up a new standalone root and are refused there with `shared-workspace-layout`.

`init` never creates or edits `.gitignore`. Git must already ignore the
[state folder](configuration.md#kit-state) `.coordination-kit/`, which the store requires;
otherwise `init` refuses with `state-not-ignored` before writing anything. The `/.*-kit/` pattern
ignores every kit's state folder at the root. Ignoring `.worktrees/` too keeps the worker
worktrees [work file](#work-file) creates untracked. Rerunning `init` with the same settings is a
no-op. See [standalone projects](../guides/standalone.md).

### check

```text
coordination-kit check [APP]
```

Read-only validation of every configured app, or one. For each app it checks work-file front
matter in the working tree. Run from a linked worktree of an app's checkout, it reads that
worktree's work files for each app in the checkout; every other app, and every app from anywhere else, is read from its
primary checkout. Configuration, crew instructions and remotes are always the root's and the
primary checkout's. Prints

```text
{schema, ok,
 apps:     [{app, path, checkout, workItems}],
 problems: [{code, message, path, line?, subject}],
 warnings: [{code, message, path}]}
```

and exits 1 when there is any problem, 2 on a usage error. `checkout` is the absolute path of the
checkout the app's files were read from, null when the checkout cannot be read. Each problem's
`subject` is its app ID and its `path` is relative to that app. The work-file rules and their
codes are in [work files](work-files.md#check). An app checkout that cannot be read is
`app-unavailable`. `warnings` is an empty list: no configuration key is deprecated. An app other than the root
that has its own `coordination-kit.json` is an `app-root-conflict` problem; see
[one root per app](configuration.md#one-root-per-app). Each crew the app declares in `crews` needs
its own [instructions](configuration.md#instructions): when its file or the root directory is
missing, an `instructions-missing` problem; when its file is also an app's instructions, an
`instructions-name-conflict` problem. Their `path` is the file, and each message names the crew.
An app without declared crews needs no crew instructions, and app instructions are never a
problem. An app checkout without a Git remote is a `remote-missing` problem, one with several is
`remote-ambiguous`, naming the remotes but never their URLs, and one whose remote has no HEAD ref
is `branch-unresolved`; see [remote and default branch](configuration.md#remote-and-default-branch).
Each message says how to fix it. See
[work files](work-files.md) and [project documentation](../guides/project-documentation.md).

## Status

### status

```text
coordination-kit status [ADDRESS] [--format json|text]
```

Read-only report of what needs attention in every configured app, or in one app (`APP`) or crew
(`APP/CREW`): pending questions, unread messages with their wake evidence (without those
[for information only](messages.md#messages-for-information-only)), active holds, stale
wake servers and whether workspace wakes are paused. It reads the store and the configuration once, runs no Git command and uses no
network. An absent store reports `absent`. [work list](#work-list) lists the work items and
[work show](#work-show) prints one.

Stdout is one JSON object, schema 4; field order is not significant.

```text
schema            4
root, store       {status: available | absent | unavailable, reason?}; reason is the store's
                  refusal code, or store-unreadable for any other failure
filters           {address}
pendingQuestions  [{id, crew, session, title, work, options, state, openedAt, ...}]
unread            [{id, from, fromRoot, to, session, wake}]
activeHolds       [{id, crew, scope, source, reason, state, setAt, releasedAt}]; scope is crew,
                  crew:ADDRESS, app:APP or work:APP:WORK_ID
staleServers      [{session, crew, wake, at}]: sessions whose latest wake was refused with
                  wake-server-stale; reconnect the server (/mcp) or restart the session
complete          false when a source, such as the store, could not be read: the report is partial
wakes             {paused}: whether workspace wakes are paused (wake pause)
```

- `to` in `unread` is the crew's address. `session` is the asker's name in a question, or the lead
  it passed to when the asker left; in a message it is the session sent to with `--session`. It is
  null when there is none.

`--format text` prints the wake pause, pending questions, unread messages, active holds and any
stale wake servers.

The command exits 0 whenever it prints a report, partial or not; `store.reason` names why the store
could not be read. Without a report it refuses: an unknown app or crew is `address-unknown`, and a
root without configuration is `config-missing`. A malformed address is a usage error (exit 2).

## Crews and wakes

A crew is an address: an app's only crew, `APP`, or one of several, `APP/CREW`. Any number of
sessions, from any harness, join it. A session is a harness and a conversation ID, belongs to one
crew and has a name unique in the root: the crew's base name, else the lowest free `BASE-N` from 2.
The base is the app ID for an app with one crew and `SHORT-CREW` for an app with several. The name
stays until the session leaves, through `/clear`, a Codex reset and a restart. The lead is the
longest-joined session; no field stores it. Stopping a session does not remove it, so its next
start resumes the conversation.

A session runs when its wake server's process lives (Claude), its wake relay's process lives (Pi
and Pi Roam), the Codex control socket lists its thread as loaded (Codex) or its live marker exists
(Mistral). A Claude session without a wake server
file, as in a standalone project without one, is assumed to run while its conversation exists: it
keeps its items and taken messages, but messages are offered to, and wakes go to, a session known to
run first, and a wake to it is refused with `manual-inbox-required`. It does not keep a rename or
`app retire` from proceeding. It is unknown whether a Codex session runs while the control socket
does not answer. The kit checks this
only when it is needed: to choose a wake target, in `msg inbox`, in `app retire` and in the commands
that show it.

### crew join

```text
coordination-kit crew join [CREW] [--default-crew]
coordination-kit crew join CREW [--default-crew] --harness HARNESS --conversation ID
coordination-kit crew join CREW --mistral-hook
```

Adds the calling session to the crew, or resumes its membership without an address, then records
the session start and prints its orientation:

```text
{schema: 1, joined, crew, session: {name, harness, conversation, lead, joinedAt},
 items: ["APP:WORK_ID"], lost: [{item, session}], counts: {inbox, questions, holds},
 cleared?: {from}, instructions?, next}
```

- `joined` is false when the membership already existed. `counts.inbox` counts the crew's open
  messages that wait for this session, without those for information only. `next` names the next command: `msg inbox` with such
  messages, else `question list` with pending questions, else `work show ITEM` for the
  session's first item, else null.
- `items` are the open items the session has. `lost` are those another session, named in
  `session`, took from it since its last start and still has; the join records a new start, so the
  next join lists none.
- `CREW` is `APP/CREW`, `APP` of a single-crew app, or `APP --default-crew` for the app's default
  crew. `APP` of an app with several crews is `crew-ambiguous`.
- A session that is already a member resumes. An address of another crew is `session-in-crew`, with
  its crew as `reason`. A session that is no member and gives no address is `caller-unbound`.
- A Claude session whose transcript proves its `/clear` from a member's conversation keeps that
  membership: its first command records the new conversation, and when that command is `crew join`
  the output adds `cleared: {from}`.
- With `--harness` and `--conversation`, a launcher joins a session before it starts, and the join
  counts as its start, also for a member. Only the operator or a session of the app at `.` may;
  another caller is `crew-not-authorized`. `HARNESS` is `claude`, `codex`, `mistral`, `pi` or
  `pi-roam`; another is `harness-unknown`. The output has no `instructions`.
- The registry stores no directory for a session: it works in its app's directory in the primary
  checkout ([crew directories](configuration.md#crew-directories)), whatever directory it joins
  from.
- `crew join` refreshes the managed `coordination-kit: standalone` section of the root's untracked
  `AGENTS.md` with the content [init](#init) writes, and in a workspace of several apps also the
  one in the checkout of the joining crew's app. Only the lines between the markers change. It
  never creates a file or a section, never changes a tracked file and never edits
  `.git/info/exclude`. `instructions` lists each file as `{path, action}`, with `update`,
  `unchanged`, `skipped` (no file, no section or a tracked file) or `markers-invalid` (left as they
  are; the join proceeds).
- Sessions may join at the same moment. `registry-conflict` means that the same conversation did, or
  that the registry changed while a session was moved; run the command again.

Vibe's main `session_start` hook runs `crew join CREW --mistral-hook` with its JSON on stdin. The
hook must identify a root session, the exact configured checkout and a live `vibe-rs` ancestor.
A verified `/clear` from the same process moves the session to the new conversation, with
`cleared`. Only a successful join writes a new marker. A second live active marker for the same
conversation blocks identity until the ambiguity clears.

### crew leave

```text
coordination-kit crew leave [SESSION]
```

Removes the calling session, or the named one, from its crew and removes its wake file, wake server file and wake lock. The store
records the leave: the open messages sent to that session alone close,
the messages it had taken return to `sent` and wake a running session of the crew, its items have no
session, and its pending questions pass to the lead. Prints
`{schema: 1, session, crew, lead}`, where `lead` is the crew's lead afterwards or null. A session
may name itself; naming another needs the operator or a session of the app at `.`
(`crew-not-authorized`), and another session known to run, not only assumed to, is
`session-running`. The operator must name a session (`session-required`); an unknown name is
`session-unknown`. A leave that stopped part way finishes when repeated.

### session end

```text
coordination-kit session end CREW
```

Vibe's main `session_end` hook passes its JSON on stdin. Coordination Kit marks the matching
process, crew and conversation marker inactive, keeping it for a later clear. A delayed end for
another conversation has no effect. Prints `{schema: 1, crew, conversation, retired}`, with
`retired` true only when an active marker changed.

### session rebind

```text
coordination-kit session rebind SESSION --from OLD_UUID --to NEW_UUID
```

Moves a Codex session to the thread a reset (`/clear` or `/new`) started, after Workspace Kit has
proved the reset in the session's managed pane. Run as the operator or the session itself. The two
IDs must be canonical, distinct UUIDs. The source must be the session's current conversation, and
the target an unnamed, loaded root thread no other session has. Coordination Kit reads both threads
in the crew's checkout or its `codexNativeCwd`, then verifies the target with
`thread/loaded/list` before changing the registry under its revision lock. A target with a native
project must match the source project.

Prints `{schema, session, crew, harness, conversation, bound, replaced: {from, revision},
registry: {revision}, seq, duplicate}`. A change has `bound: true`, `duplicate: false`; an exact
retry has `bound: false`, `duplicate: true` and the recorded session sequence. A session of
another harness is `rebind-not-codex`, an unproved thread `rebind-thread-unverified`, an
unavailable native probe `rebind-native-unavailable` and a changed source
`rebind-source-mismatch`.

### crew list

```text
coordination-kit crew list
```

Prints every configured crew with its launch facts and sessions, from the
[registry](registry.md). Needs no session. `revision` is the registry revision. `root` and
`stateDir`, Coordination Kit's own state folder, are absolute paths with links resolved; other
kits derive their state folders from `root` as `<root>/.<kit>/`
([kit state](configuration.md#kit-state)).

```text
{schema: 1, revision, root, stateDir, codexControlSocket,
 apps:  [{app, path, branch, short, name, instructions}],
 crews: [{address, app, short, crew, default, base, cwd, codexNativeCwd, claudeLaunchCwd,
          instructions,
          sessions: [{name, harness, conversation, lead, joinedAt, clearedFrom, codexResetFrom,
                      frontend}]}]}
```

- `crew` is null for an app's only crew. `base` is the base of its session names. `sessions` is in
  joining order, so the first is the lead; it is empty for a crew without sessions.
- `short` and `name` are the app's configured
  [short and display names](configuration.md#apps-and-crews), each defaulting to its ID.
- `cwd` is where the crew works, its app's directory in the app's primary checkout
  ([crew directories](configuration.md#crew-directories)), reported whether or not it exists.
  `codexNativeCwd` is the directory used for Codex grouping: `root` for an app with one crew and
  `cwd` for an app with several. `claudeLaunchCwd` follows the same rule and is where a launcher
  starts a Claude session, so the Claude app groups it by workspace.
- An app's `instructions` are its [app instructions](configuration.md#instructions), which apply
  to every crew of the app; a crew's are its own, null for the crew of an app without `crews`.
  Each is null when the file is missing.
- `codexControlSocket` is the control socket path, so a launcher can start the first Codex session;
  an invalid [socket setting](#codex-control-socket) refuses `codex-control-socket-invalid`.
  `stateDir` is reported before the state folder exists, and a root without a registry reads as
  revision 0 with no sessions.
- `clearedFrom` lists the conversations a Claude, Mistral or Pi session was cleared from and
  `codexResetFrom` the proven Codex reset predecessors, oldest first, each at most 16. `frontend` is
  the process that shows the session, `{conversation, cwd, pid, startTime}`: for a Mistral session
  exactly one live active marker matching it, for a Pi session the Pi process its live wake relay
  recorded for its current conversation; else null. A launcher uses it to find a session's terminal. An app's `branch` is its checkout's
  [default branch](configuration.md#remote-and-default-branch). All paths are absolute.

### crew check

```text
coordination-kit crew check [CREW...]
```

Checks each session of every crew, or of the addressed crews: does its harness have its
conversation (a Claude transcript, a Codex thread read through the control socket, or a Mistral
live marker), does it run, and does the Codex control socket answer. Sends nothing and needs no
session. Prints

```text
{schema: 1, ok, revision, problems: [{code, kind, subject, message}],
 warnings: [{code, kind, subject, message}],
 sessions: [{name, crew, harness, conversation, exists, running, socket, items, lost}]}
```

- `kind` is `crew`, `session` or `socket`; `subject` is the crew, the session name or the socket
  path.
- `exists` and `running` are true, false or null when unknown. A Mistral session's `exists` is
  false until its start hook first ran, then true while a live marker names it, else null. A Pi or
  Pi Roam session's `exists` is null: the kit does not read their session stores.
  `socket` is whether the Codex control socket answered, null for other harnesses. `items` are the
  items the session has, and `lost` those another session took from it since its last start.
- The one problem is `codex-socket-unavailable`. A missing or unknown conversation is the warning
  `conversation-missing` or `conversation-unknown` (the harness could not be read), so a session
  recorded before its first launch leaves `ok` true. A session that is not running is neither a
  problem nor a warning. A crew without sessions is the warning `crew-empty`.
- Claude sessions are checked against the transcripts under `$CLAUDE_CONFIG_DIR/projects`, else
  `$HOME/.claude/projects`; Codex sessions share one control connection, opened only when a
  checked session is on Codex. Exits 0 when there is no problem, else 1 after the report.

Coordination Kit owns what needs a conversation ID: `crew join`, `crew list` and `crew check`.
Workspace Kit owns what needs a process or a terminal pane.

#### Codex control socket

Wakes, `crew list` and `crew check` use `$CODEX_CONTROL_SOCKET` when it is set, else
`$HOME/.codex/app-server-control/app-server-control.sock`. A set `CODEX_CONTROL_SOCKET` that is
not a nonempty absolute path, or a relative `HOME` without it, never falls back to the default:
`crew list` refuses with `codex-control-socket-invalid` when it would report the socket, and
`crew check` reports `codex-socket-unavailable`.

### app rename and crew rename

```text
coordination-kit app rename OLD NEW
coordination-kit crew rename APP/OLD APP/NEW
```

Renames an app, or one crew of an app, everywhere in one step:

- `coordination-kit.json`: the app key, or the crew in `crews` and `defaultCrew`.
- The registry: each session's crew, and the name of each session of a crew whose session base
  changes, keeping its number: `bob-2` becomes `robert-2`. The renamed sessions' wake files,
  wake server files and wake locks are removed, and their outstanding wakes settled, so the next
  message wakes each under its new name.
- The store: a `name.renamed` event in the journal with the renamed sessions. Events keep the names
  they recorded and read under the new ones: messages, questions, holds, sessions, work records,
  their owners and assignees, and `OLD:WORK_ID` references in hold targets and links.
- Each work file in an app's working tree whose `owner` names the former identity.

Other kits' state folders keep their paths. Commit `coordination-kit.json` and the rewritten work
files afterwards. Until then, a committed work file's `owner` that names the former identity
resolves to the new one through the store's renames. The former name addresses nothing and is
never configured again.

- The operator or a session of the renamed app may rename; another session is refused with
  `rename-not-authorized`.
- `app rename` with `APP/CREW`, `crew rename` without, two crews of different apps and `OLD` equal
  to `NEW` are usage errors.
- Refusals (exit 3), before anything is written: `rename-reserved`, either name is
  `coordination-kit/operator` or `coordination-kit/watchdog`; `rename-unknown`, `OLD` is not
  configured, or was renamed to another name; `rename-target-exists` with `NEW` as `reason`, `NEW`
  is configured, is a former name or owned work records, questions, received messages or sessions
  in the store, as a [retired](#app-retire) app did; `session-name-taken` with the
  name as `reason`, a session of another crew has a new session name; `session-running` with the
  names as `reason`, a session to rename is known to run or its state is unknown.
- `config-conflict` and `registry-conflict` (exit 1): the configuration or registry changed
  during the command; run it again.

The configuration is written first and the journal last. When the command stops in between, run
it again: with `NEW` configured and `OLD` not, it finishes the registry, the work files and the
journal record and reports `resumed: true`. Prints `{schema, kind, from, to, crews: [{from, to}],
sessions: [{from, to}], config, registry: {revision} | null, workFiles: [{path, from, to}],
resumed}`.

### app retire

```text
coordination-kit app retire APP
```

Removes an app from this root, for an app that has moved to another root or ended:

- The state directory: the app's sessions' wake files, wake server files and wake locks.
- The registry: the app's sessions.
- `coordination-kit.json`: the app's entry.

It writes them in that order, so a run that stops in between leaves a valid root, and running it
again finishes the retirement. The app's history stays in the journal and reads as before;
[work list](#work-list) lists only its started, unfinished records while it is not configured,
and a send to it is refused with `recipient-unregistered`, as for any address the configuration
does not name. Work files,
instructions files and the app's checkout are unchanged. The app may be configured again, in this
root or another: its history then reads again. An app removed from the configuration by hand while
the registry keeps its sessions has those sessions removed.

- Only the operator or a session of the app at `.` may retire; another session is refused with
  `crew-not-authorized`. `APP/CREW` is a usage error.
- Refusals (exit 3): `retire-unknown`, `APP` is not configured and the registry has no session of
  it; `retire-root-app`, `APP` is the app at `.`.
- `retire-blocked` (exit 3) names everything that keeps the app from retiring. `reason` lists
  each blocker as `KIND ID`, and the line adds `app` and `blockers`, each `{id, kind, settle}`
  where `settle` says how to clear it:

  | Kind              | ID            | Blocks while                                                                      |
  | ----------------- | ------------- | --------------------------------------------------------------------------------- |
  | `session`         | session name  | A session of the app is known to run.                                             |
  | `session-unknown` | session name  | The Codex control socket does not answer, so whether the session runs is unknown. |
  | `work`            | `APP:WORK_ID` | A work item of the app, or owned by one of its crews, is started and unfinished.  |

  `work close` reads the item's work file through its configured app, so started work is settled
  before the retirement. For an app that is not configured, `settle` says to add it to
  `coordination-kit.json` again first.

  ```json
  {
    "error": "retire-blocked",
    "reason": "session game-tech; work game:g-0001",
    "app": "game",
    "blockers": [
      { "id": "game-tech", "kind": "session", "settle": "end the session game-tech" },
      {
        "id": "game:g-0001",
        "kind": "work",
        "settle": "work close game:g-0001"
      }
    ]
  }
  ```

- `config-conflict` and `registry-conflict` (exit 1): the configuration or registry changed
  during the command; run it again.

Prints `{schema, app, crews, config, registry: {revision} | null, removed, open}`, where `removed`
lists the files removed and `open` what the app leaves open in the store, each `{id, kind,
settle}`, for the operator to settle afterwards:

| Kind       | ID          | Open while                                                                      | `settle`                                    |
| ---------- | ----------- | ------------------------------------------------------------------------------- | ------------------------------------------- |
| `hold`     | hold ID     | An active hold is owned by a crew of the app or holds one, the app or its work. | `hold release ID`                           |
| `question` | question ID | A crew of the app has a pending question.                                       | `question answer ID, or question cancel ID` |
| `message`  | message ID  | A message to a crew of the app is not closed, taken or not.                     | `msg close ID`                              |

### wake pause

```text
coordination-kit wake pause
```

Waits for every wake in progress to finish, then pauses workspace wakes and prints
`{"schema": 1, "paused": true}`. Messages are still stored while wakes are paused.

### wake resume

```text
coordination-kit wake resume
```

Resumes workspace wakes, then tries a wake for each crew with a pending message, also a crew under
a hold or a pending question, and prints
`{"schema": 1, "paused": false, "wakes": [{crew, status, inboxPending?}]}`, the crews in name
order. `status` is a [wake status](messages.md#wake-notices), so a held crew shows as `refused`;
crews without a wake are left out. `inboxPending`, `{"command": "msg inbox", "count": N}`, is
present when the wake was not accepted and N messages to the crew wait unread.

### wake serve

```text
coordination-kit wake serve [--poll DURATION]
```

The stdio MCP server a Claude session starts from its MCP configuration. It serves the session
whose conversation, or a conversation it was cleared from, is the launching
`CLAUDE_CODE_SESSION_ID`, and emits one notification per wake of that session. It records its
status in `.coordination-kit/wake/NAME.server.json`, which makes the session count as running. A
process without a Claude session is refused with `session-required`. `--poll`, a positive
[duration](#durations), defaults to `5s`. See [wake server](messages.md#wake-channel). After an
install the server [replaces itself](messages.md#replacement-after-an-install) with the new CLI.
Wakes for a server that has not are refused with `wake-server-stale`; see
[stale wake server](messages.md#stale-wake-server).

## Harnesses

### harness wakes

```text
coordination-kit harness wakes --harness pi|pi-roam --conversation ID [--from ID ...] [--poll DURATION]
```

The wake relay of one Pi or Pi Roam session, started by the Pi extension or the Pi Roam plugin
that [harness extension](#harness-extension) names. It serves the registered session with that
harness whose current conversation is `ID`, not one it was cleared from, and prints one JSON line
`{"seq": N, "text": NOTICE}` per wake of it, with the same [notice](messages.md#wake-notices),
coalescing, start and pause rules as [wake serve](#wake-serve). It records the same
[status file](messages.md#channel-status-file), which makes the session count as running, and
[replaces itself](messages.md#replacement-after-an-install) after an install. It ends with exit 0
when its stdin closes, so it ends with the process that started it, and with exit 1 when its
output fails. `--poll`, a positive [duration](#durations), defaults to `2s`. A noncanonical ID is
`invalid-conversation-id`. See [Pi wake relay](messages.md#pi-wake-relay).

For `pi`, the relay records its parent, the Pi process, as the session's `frontend`, and refuses
`frontend-unavailable` when it cannot read that process. `--from`, for `pi` only and repeatable,
lists the conversations the same Pi process left by `/new` since it started, resumed or forked,
oldest first. When no session has `ID` or left it, the session with the latest of them moves to
`ID` and appends the conversations it left to `clearedFrom`. Its status file, when a relay wrote
one, must name the same Pi process generation, else `rebind-frontend-mismatch`; none of them
registered is `rebind-source-mismatch`. Either is reported on stderr and the relay goes on.

### harness extension

```text
coordination-kit harness extension pi|pi-roam
```

Prints the absolute path of the file Pi loads as an extension (`pi`) or of the folder Pi Roam
installs as a plugin (`pi-roam`), inside the installed package. A package without it is
`extension-unavailable`.

## Messages

### msg send

```text
coordination-kit msg send --to ADDRESS|APP:WORK_ID [--default-crew] [--from ADDRESS] [--key KEY] --body-file FILE [--link KIND:ID ...] [--fyi]
coordination-kit msg send --to ADDRESS|APP:WORK_ID [--default-crew] [--from ADDRESS] [--key KEY] --body TEXT [--link KIND:ID ...] [--fyi]
coordination-kit msg send --session NAME [--from ADDRESS] [--key KEY] --body-file FILE [--link KIND:ID ...] [--fyi]
coordination-kit msg send --session NAME [--from ADDRESS] [--key KEY] --body TEXT [--link KIND:ID ...] [--fyi]
coordination-kit msg send --workspace PATH [--to ADDRESS] [--default-crew] [--key KEY] --body-file FILE [--link KIND:ID ...] [--fyi]
coordination-kit msg send --workspace PATH [--to ADDRESS] [--default-crew] [--key KEY] --body TEXT [--link KIND:ID ...] [--fyi]
```

Stores a message for a crew, an item or one session, then attempts its
wake; see [send a message](messages.md#send-a-message) for who is offered it. A crew is
`APP/CREW`, `APP` of a single-crew app, or with `--default-crew` the default crew of `APP`; `--to
APP` of an app with several crews is `crew-ambiguous`. `--to APP:WORK_ID` addresses the crew that
owns the open item. `--session` is for the operator or a session of the app at `.`. The message
records `session` and `item`. The sender is the calling session's crew, the operator at
a plain shell, or the address
`--from` names, which need not be configured
or registered: a configured app's address must name one of its crews, and any other well-formed
address except a reserved `coordination-kit` one is a declared sender label. `--key` makes a
retry the same message. `--body-file` is read relative to the working directory and must be UTF-8.
`--link` values are `KIND:ID`, such as `work:ck-0017`; the kind ends at the first `:`.
`--fyi` marks a message [for information only](messages.md#messages-for-information-only). Prints
`{schema, message, duplicate, wake}`, and exits 0 for a stored message or a duplicate. See
[send a message](messages.md#send-a-message) for keys, attribution and the refusal codes.
`--workspace PATH` sends to the root at PATH on this machine instead; see
[messages to another workspace](messages.md#messages-to-another-workspace).

### msg inbox

```text
coordination-kit msg inbox [--peek]
```

Takes the messages offered to the calling session in one transaction, including those a session
that no longer runs or has left had taken, closes those
[for information only](messages.md#messages-for-information-only), clears a wake that went to it and starts a new wake
failure streak for the crew. `--peek` prints the same listing and takes nothing, so it works
while the crew is held.

Prints text, or one line when there are no messages:

```text
1 message for dashboard-builder of dashboard/builder

Message 1 of 1
ID: 00000000-0000-4000-8000-000000000001
From: dashboard/reviewer (verified)
Sent: 2026-11-04T03:00:00.000Z
Item: dashboard:dash-0017
Links: pr:42, work:dashboard:dash-0017
Body:
    The whole body, each line indented by four spaces.

Other open messages of the crew:
00000000-0000-4000-8000-000000000002 from delivery-kit, taken by dashboard-builder-2

Next, once handled: msg close 00000000-0000-4000-8000-000000000001
```

Only the listing itself has unindented lines, so a body cannot imitate another message. In a body,
CR, VT, FF, NEL, LS and PS become line breaks, and other control characters except the tab print as
`\xNN`, which looks the same as those four characters written in the body; `--format json` has the
exact body. `Item` is the item the message was sent to and `Links` its links. A message from a
registered session of this root is followed by `Reply: msg send --to CREW --body TEXT`. A message
from a session of another workspace reads `From: CREW in PATH`, followed by
`Reply: msg send --workspace PATH --to CREW --body TEXT`; from a session whose crew is unknown,
`From: unknown session in PATH` and the reply with `--to CREW` for a crew to name there.

A message for information only is closed by the read, also when the output is then lost.
Until a [store prune](#store-prune), [msg history](#msg-history) still lists it and
[msg show](#msg-show) prints it with its body.

`--format json` prints `{schema, crew, session, count, messages, others, next}`: `messages` are the
session's messages with their bodies, `others` the crew's other open messages without bodies, each
with `takenBy`, the session that has it, or null. A message for information only has
`fyi: true`. `next` names the first message that is not for information only: `msg close ID` when it is the
only one, `N messages; msg close ID` when there are `N`, null when there is none.

### msg show

```text
coordination-kit msg show ID
```

Prints one message with its body, its first wake and its latest wake diagnostics (`outcome`,
`reason`, `blocker`, `nextAction`) for any caller, a plain shell included, and records nothing.
`--format text` prints the message as `msg inbox` does, with its `State` and `Wake` outcome.

### msg close

```text
coordination-kit msg close ID... [--work [APP:]WORK_ID] [--superseded-by ID] [--question SAFE_ID] [--evidence REF ...]
```

Closes messages, taken or not, in one transaction that writes nothing if any of them fails; the
refusal of several messages names the one that failed as `id`. An ID given twice counts once. The
options apply to every message. Records `--superseded-by` and `--work` as `APP:WORK_ID`, the
item the messages continue in, which need not exist or be open. Any
session of the message's crew, or the operator, closes it (`not-recipient`). `--question` cites the
crew's answered question linked to the message as `question:ID` evidence; a question links one
message, so it closes one. Repeating the same close is a no-op.

Prints `Closed ID` or, for a repeat, `Already closed ID` per message. `--format json` prints
`{schema, message, duplicate}` for one message and `{schema, results}`, in input order, for several.

### msg history

```text
coordination-kit msg history [ADDRESS] [--since ISO_TIMESTAMP] [--limit N]
```

Prints `{schema, events}`: message event metadata in order, without bodies, optionally only events
touching the addressed crews. The address of an app the configuration does not declare selects the
declared `--from` sender it names. `--since` takes a date or a timestamp with a timezone, as
[work list](#work-list) does. `--limit`, 1 to 999999, keeps the first `N` events and defaults to 1000.

## Questions and holds

### question open

```text
coordination-kit question open [SAFE_ID] --title TEXT [--work [APP:]WORK_ID] [--option LABEL ...] [--message UUID] [--depends-on [APP:]WORK_ID ...]
coordination-kit question open [SAFE_ID] --title TEXT [--work [APP:]WORK_ID] --option-json JSON ... [--message UUID] [--depends-on [APP:]WORK_ID ...]
```

Records the session crew's prompt before the prompt is shown. Choices are optional; when given
there are 1 to 8 (`invalid-options` otherwise), and `--option` and `--option-json` do not combine.
Each `--option-json` is one choice, a label or `{"label": TEXT, "description": TEXT}` with an
optional description.
`--message` links a message the crew has taken for a later `msg close --question`. The question
records the asking session. `--depends-on` fences
those work items until the question closes and is recorded as the question's `dependsOn`, from
each supported harness; a Codex session's question also has `codex` with its thread. `--work` names the item the answer's decision line belongs to, which
must belong to the session crew's app (`work-app-mismatch`). Needs a session.

### question answer

```text
coordination-kit question answer SAFE_ID [--work [APP:]WORK_ID] --text TEXT [--by user|CREW]
```

Records the answer and closes the question. The work item defaults to the question's and must
belong to the question crew's app (`work-app-mismatch`). On success it attempts one wake of the
question's crew, aimed at the session that asked, else the lead. When an answer fails and the
question stays pending, a refusal line adds `pending: {question, wakeGuard}`, and any other
failure adds a `Hint:` line naming the question and the crew whose wakes it withholds.

Prints `{schema: 1, question, duplicate, decisionLine, wake}`. `decisionLine` is the
[decision line](work-files.md#decision-lines) for the answer's work file, which the command leaves
unchanged. When the work file in the main checkout of the question crew's app has one line that
answers the question, that line is printed. Otherwise its number is one above the file's highest,
or `D<n>` when the answer has no work item, that file cannot be read or several of its lines answer
the question. Repeating the same answer prints it with `duplicate: true`; a different answer is
`already-closed`.

### question cancel

```text
coordination-kit question cancel SAFE_ID --reason TEXT
```

Cancels a pending question and attempts one wake of its crew.

### question list

```text
coordination-kit question list [ADDRESS] [--state pending|answered|cancelled]
```

Lists questions in opening order, optionally only those of the addressed crews, each answered one
with its answer. Prints `{schema: 1, questions: [{id, crew, session, state, ...}]}`, with `crew`
and `session` as in [status](#status).

### hold set

```text
coordination-kit hold set [HOLD_ID] TARGET --reason TEXT
```

Sets a hold owned by the caller. `TARGET` is `APP/CREW` for one crew, `APP` for every crew of the
app (scope `app:APP`, which also holds crews added to the app later), or `APP:WORK_ID` for one work
item. Without `HOLD_ID` the ID is generated as `h-<owner>-<n>`, the owner's address with slashes
and underscores as dashes. Until it is released, a hold withholds wakes of each crew it holds and
refuses `work take` of each item it covers: the item itself, or any item a held crew owns.
`crew join` counts a crew's active holds.

### hold release

```text
coordination-kit hold release HOLD_ID
```

Releases a hold. Only its owner or the operator releases it (`not-owner`). Attempts one wake
of each crew it held: the crew of a crew hold, every configured crew of an app hold's app, none for
a work hold. Prints `{schema, hold, duplicate, wakes: [{crew, status}]}`.

### hold list

```text
coordination-kit hold list [ADDRESS] [--state active|released]
```

Lists holds in setting order, optionally only those owned by or holding the addressed crews; an app
hold holds every crew of its app. A historical hold whose target no longer maps onto a configured
app or crew is still listed without the filter.

## Work

A work item is described by its work file on the app's default branch (see
[work files](work-files.md)), which [work new](#work-new) writes. An absent work file is
`work-file-missing`; one that is not a regular file, lacks valid front matter or names another ID,
or that Git cannot read, is `work-file-invalid`, whose `reason` names the cause. Writes accept a
session of the item's owner crew or the operator (`not-owner`). Each write prints one JSON object
with `duplicate`, the item's store `record` and `next`, the next command for the caller or null.

An item is assigned to at most one session, and a session may hold several items. The assignment
belongs to the session while it runs: an item whose session does not run, or has left, is free for
another session of the crew to take. Nothing is written when a session stops. A blocked item keeps
its session. Assignments stay in this store; [work sync](#work-sync) does not share them. No command
creates, resets or deletes an item's branch or worktree.

### Sync after a transition

`work new`, `take`, `drop`, `block`, `unblock`, `ready` and `close` add `sync` to their output. It is null when the app does not set [`workSync`](configuration.md#apps-and-crews); the
command then never runs a sync. Otherwise the command runs [work sync](#work-sync) after it records
its change, and `sync` reports the result. A failed sync never undoes the recorded change.

| `sync.status` | Meaning                                                                                       | Exit              |
| ------------- | --------------------------------------------------------------------------------------------- | ----------------- |
| `synced`      | The sync's `conflicts`, `invalid`, `resolved`, `items`, `newJournal`, `repository` and `tip`. | The command's own |
| `problems`    | The same fields, with conflicting or invalid items.                                           | 1                 |
| `pending`     | `{code, reason}`: a transient failure. The next transition or `work sync` retries.            | The command's own |
| `refused`     | `{code, reason}`: any other failure, which a retry repeats.                                   | 1                 |

Transient failures are those a retry clears:

- `work-remote-unreachable`: a fetch or push that could not reach the remote, such as an
  unresolvable host, a refused, reset, closed or timed-out connection, an unreachable network, an
  HTTP 5xx response or a transfer cut short.
- `work-push-unconfirmed`: a push the remote rejected because its branch kept moving after the sync
  fetched and reconciled again.
- `work-sync-busy` and `journal-busy`: another process holds the app's sync lock or the store.
- `work-local-changed`: another command recorded work while the sync ran.

Every other failure needs handling, including `work-remote-denied` (refused credentials or
access), `work-git-failed`, `work-journal-diverged`, `work-journal-history-lost`,
`work-journal-tree-invalid`, `work-journal-item-invalid`, `work-journal-tip-invalid`,
`work-journal-invalid` and `work-cursor-invalid`.

### work list

```text
coordination-kit work list [TEXT]
coordination-kit work list [--state open]
coordination-kit work list --state closed [--since ISO_TIMESTAMP] [--audit]
```

Lists the open work of every configured app: each item with its app, title, owner, milestone,
`blocked`, `closedAt`, `commit`, `assignee` and `started`. `assignee` is `{session, running}` or
null, where `running` is null when it cannot be told; `started` is true once a session first took
the item. An open item is a work file on the default branch, joined with
its [store work record](store.md), whose milestone is not `done`, `declined`, `cancelled` or
`superseded`. A store record of a configured app without a work file keeps its item. Of an app that is not
configured, as after [app retire](#app-retire), only the started, unfinished records are listed. Prints
`{schema, status, match: null, query: null, items, apps, store, complete}`.

With `TEXT`, lists the items, open or closed, whose ID or title matches it: an exact ID first, then
a normalized title, then all query tokens. Prints `{schema, status, match, query, items, apps,
store, complete}`, where `status` is `listed`, `match`, `ambiguous`, `no-match` or `unavailable`.

`--state closed` lists the closed items, newest first. `closedAt` is the time the store recorded
the close; an item closed only in its work file has none and lists last. With `--since`, only
items the store closed at or after that time list. `--since` takes a date, read as midnight UTC,
or a timestamp with a timezone, such as `2026-12-17` or `2026-12-17T09:00-05:00`; a time without a
timezone is a usage error. `--audit` keeps user-originated work-file items (an `approved`
reference that starts with `user`). Prints `{schema, status, since, audit, items, apps, store,
complete}`, with `since` normalized to UTC (null without `--since`). `--state` is `open` (the
default) or `closed`; `TEXT` takes no `--state`, and `--since` and `--audit` need
`--state closed`.

`--format text` prints the same items for a person: a count, then one line per item with its app,
ID, milestone, `blocked`, assignee (marked `stopped` when it does not run) and title, and a closing
line when some apps or the store could not be read.

`commit` is the released commit [work close](#work-close) recorded for a done item, else null.
`apps` lists every configured app as `{app, name, path, checkout, crews, status, reason, main}`,
where `main` is the default branch's commit. Several apps may share a checkout. Each checkout is
read at its local [default branch](configuration.md#remote-and-default-branch) with no fetch and no
history walk. The command writes nothing, exits 1 with `status-incomplete` when the store or an
app is unavailable, or, after the output, refuses with the store's own code when a retry cannot
clear it, as [status](#status) does.

#### Milestones

A work-file item takes the first milestone that applies:

1. The store's close: `done`, `superseded` or `cancelled`.
2. `superseded`: front matter `superseded`, or an active work file on the default branch names it in
   `supersedes`.
3. `cancelled`, `declined` or `done`: the front-matter status.
4. `ready`, then `in-progress`: the store recorded the item ready, or a session took it.
5. `approved`, then `proposed` for `proposed` or any other value.

An open item is `blocked` when its store record has an open block.

### work show

```text
coordination-kit work show WORK
```

Prints `{schema, app, id, owner, workFile, record, holds, assignee, previous, branch, worktree}`:
the item's owner, its work file's `{path, status, title}`, its store record, null without one,
and covering holds. The record is `{repository, id, owner, state, parent, children, startedAt,
readyAt, finishedAt, finishedStatus, successors, block, commit, updatedAt}`. A store record whose
work file is no longer on the default branch prints with `workFile: null`; without a record, that
item is `work-file-missing`.

- `assignee`: `{session, harness, conversation, takenAt, running}`, or null when no session has the
  item. `running` is null when it cannot be told; for `work take` by the assignee itself it is true.
- `previous`: the sessions that had the item, oldest first, as `{session, harness, conversation,
takenAt, droppedAt}`. Harness and conversation identify a session, since a name can be reused.
- `branch`: the item's branch, named after its ID, in the app's checkout, or null when it does not
  exist.
- `worktree`: `{path, dirty}` for the worktree on that branch, or null; `dirty` is whether it has
  uncommitted changes.

### work history

```text
coordination-kit work history WORK
```

Prints a work-file item's store events in order.

### work new

```text
coordination-kit work new WORK --title TEXT --scope TEXT [--crew ADDRESS] [--ai-review required|off] [--approved REF]
```

Writes the work file of `WORK`, as `[APP:]PREFIX-NNNN`, at `docs/work/<id>.md` under the app's
path, in the caller's Git worktree when it belongs to the app's checkout, else in the checkout,
as [work files](work-files.md#new-items) describes. It writes no other file and commits nothing:
commit the file and land the commit, and the item exists once the file is on the default branch.
The file is
`status: proposed`, or with `--approved REF` `status: approved` and `approved: REF`, such as
`--approved "user, 2026-12-18"`. `--crew` takes one crew of the item's app, `APP/CREW`, or `APP`
for a single-crew app; another value is `app-owner-unconfigured`. Without `--crew` the item's crew
is the app's default crew: its configured `defaultCrew`, or the only crew of a single-crew app.
`--ai-review` overrides the configured
[AI review](configuration.md#review) for this item. An ID with a work file on the default branch
or in the worktree is `work-file-exists`, and one the store records as work is `work-exists`.
Prints `{schema, app, id, path, status, next, sync}`, where `next` is `work take APP:WORK_ID`, to
run once the file is committed.

### work take

```text
coordination-kit work take WORK [--parent [APP:]WORK_ID] [--session NAME] [--reassign]
```

Assigns an open item, one whose work file is `proposed` or `approved` (`work-not-open`), to the
calling session. The first take starts the item and approves a proposed one. Taking an item the
session already has writes nothing. A covering work, crew or app hold refuses it (`work-held`), as
does a pending question that names it in `--depends-on` (`work-question-pending`). `--parent` links
the parent, an item of a configured app whose work file is on its default branch
(`parent-missing`); the item itself or a malformed reference is `invalid-parent`, and another parent
is `parent-conflict`.

An item another session has is `work-taken`, whose `reason` names that session, while that session
runs, and `work-assignee-unknown` when that cannot be told. An item whose session does not run is
taken over. `--reassign` takes it in every case. The session that had it moves to `previous`, and
the next `crew join` or `crew check` of that session lists the item under `lost`.

`--session NAME` assigns the item to the named session of the owner crew, for the operator or a
session of the app at `.` (`crew-not-authorized`); an unknown name is `session-unknown`, and a
session of another crew is `not-owner`. The operator without `--session` is `session-required`.

Prints the [work show](#work-show) fields. `next` is the `git worktree add` command that creates
`.worktrees/WORK_ID` on branch `WORK_ID` in the app's checkout when no worktree has that branch,
else `work review APP:WORK_ID`.

### work drop

```text
coordination-kit work drop WORK
```

Gives up the item: it keeps its history and state and has no session. Only the session that has it,
or the operator, may (`work-taken` otherwise). An item that no session has writes nothing. `next` is
null.

### work file

```text
coordination-kit work file WORK
```

Prints the path of the item's work file on the default branch, relative to the app's checkout
root, such as `docs/work/ck-0001.md`.

### work block

```text
coordination-kit work block WORK --reason TEXT [--owner ADDRESS]
```

Records the item blocked with a reason and, optionally, the address of the crew that can clear it
(`owner-unregistered` otherwise), which gets a notice. The item keeps its session. `next` is
`work unblock APP:WORK_ID`.

### work unblock

```text
coordination-kit work unblock WORK
```

Clears the item's open block. `next` is `work review APP:WORK_ID`.

### work review

```text
coordination-kit work review WORK
```

Runs the configured [AI review](../guides/ai-review.md) of the checkout `HEAD` against its merge
base with the app's default branch. The working directory must be in a worktree of the app's
checkout, such as `.worktrees/WORK_ID`; elsewhere it refuses with `work-checkout-mismatch`, whose
`reason` names the expected checkout and the actual worktree and branch. The review reads the policy and the item's work file on that
branch. Exits 0 when the review passes, is advisory, or is turned
off by the configuration or the item (`{"status":"off"}`). With `findings` or `needs-decision` it
prints the result and exits 1 with nothing on stderr; a provider failure is the transient
`ai-review-provider-failure`, whose `reason` is `REVIEWER: ERROR: CAUSE` for the first failed
report. Each failed report carries that cause as `reason`, such as the end of the reviewer's
stderr with any credentials in a URL removed. A policy that cannot be used is
`ai-review-invalid-policy`, whose `reason` names the cause, such as invalid JSON, a configuration
problem, or a reviewer skill that is missing, empty, too large or not a regular file. A missing or
empty scope is `ai-review-scope-unavailable` with its cause. The result's `reviewers` lists each reviewer that ran, with its
`harness` and `model`. A reviewer runs only on the harnesses its `model` object names. When no reviewer
runs, it refuses with `ai-review-no-reviewer` (exit 3). See
[reviewers per harness](../guides/ai-review.md#choose-reviewers-per-harness). `next` is
`work ready APP:WORK_ID --summary TEXT --evidence REF` when the review passed, is advisory or is
off, else null.

### work ready

```text
coordination-kit work ready WORK --summary TEXT --evidence REF ...
```

Records a started item ready for integration after its required AI review, which refuses with
`ai-review-no-reviewer` when no reviewer runs on the review's harness. Like
[work review](#work-review), it runs in a worktree of the app's checkout
(`work-checkout-mismatch`). `--summary` says what the
candidate does in one line, and each `--evidence` names a check that passed by reference, such as
`ci:run-42` or a URL, without whitespace (`invalid-ref`). The item records both on its
`work.ready` event, which [work history](#work-history) prints. An item taken with `--parent`
notifies the parent item's owner. The item then lands through the forge or a fast-forward push of
the default branch, by the project's own procedure, and [work close](#work-close) closes it, which
`next` names.

### work close

```text
coordination-kit work close WORK [--ci-timeout DURATION]
```

Closes an item as its work file on the app's
[default branch](configuration.md#remote-and-default-branch) says: `done`, `superseded` or
`cancelled` (`work-not-done` otherwise). A `done` item is released: its released commit, the newest commit on
the default branch that set the work file to `done` (`work-merge-unobserved` without one), is on
the remote's default branch (`work-not-pushed` otherwise; a checkout without a remote skips this)
and every
[CI](configuration.md#ci) run on that commit passed. The close records the released commit, which
[work list](#work-list) and [work show](#work-show) report as `commit`. It waits while a run is still
running, reading the forge every 30 seconds for up to `--ci-timeout`, a
[duration](#durations): `30m` by default, at most `24h`, and `0` reads once. GitHub's check runs
and commit statuses count; the latest run of each name decides. A check run passes with `success`
or `skipped`, and a status with `success`. A commit without runs stays pending until 120 seconds
of the wait have passed, so the forge can register its runs, and then passes; with
`--ci-timeout 0` it passes at once, and with a timeout under `2m` it stays pending. A remote that
names no forge has nothing to wait for. While a
run has failed or still runs at the end of the wait, the item stays open: the report's `ci` gives
the commit, its `state` (`failed` or `pending`) and each run's `name` and `state`, `next` repeats
the command, and the command exits 1. A `superseded` item needs a successor on that branch that
names it (`successor-missing`). A `cancelled` item closes at once.

### work sync

```text
coordination-kit work sync [APP] [--resolve ID=local|published ...]
```

Exchanges an app's work journal through its checkout's only
[remote](configuration.md#remote-and-default-branch) on the journal branch:
`coordination-kit-work` for an app at the checkout root, else `coordination-kit-work-<app>`.
`APP` defaults to the app holding the working directory, else the only app
(`work-app-required`). The app must set [`workSync`](configuration.md#apps-and-crews) to `true`;
otherwise sync refuses with `work-sync-disabled`, whose `reason` names the app and the option,
before any Git work. Prints `{schema, repository, items, tip, newJournal, conflicts, invalid,
resolved}`:

- `newJournal` is `{previousTip}` when the cursor records a tip and the branch was deleted or
  renamed after this clone last saw it, and when another clone restarted it from the tip this
  clone last saw. The sync starts a fresh branch from the local items, or follows the restarted
  one and publishes the local items on it. Otherwise it is null, as on a first sync, which has no
  cursor tip.
- `conflicts` lists the items that both this clone and the published journal changed since this
  clone last synced. A conflicting item keeps its local form, which is not published, and imports
  nothing. Every item in `conflicts` is one `--resolve` settles.
- `resolved` lists the items `--resolve` settled.
- `invalid` lists `{id, code, message}` for each other item left unsynced, which `--resolve` does
  not settle: a work file that breaks `check`'s field rules (the rule's code, such as
  `field-invalid` for an `owner` that names no crew of the app) or that cannot be read
  (`work-file-invalid`), a work file whose owner or status differs from the journal
  (`work-file-mismatch`), and an item that depends on one of these or on a conflict
  (`work-parent-conflict`). Such an item imports nothing and is not published.

`conflicts` and `invalid` exit 1 when nonempty, with nothing on stderr; the other items synced.

A work item exists only while its work file is on the default branch: sync neither publishes nor
imports an item without one, and does not report it. A published item stays published, and a
clone imports it once its default branch has the file. A published item that breaks the current
journal rules, such as one whose ID is not a work ID, stays published as it is and takes no part
in the sync. A cursor tip this clone no longer holds, even after the fetch, counts as no tip: the
sync runs as a first sync.

Entries match by store key: an item has one start and one close, and its other entries match by
content. Both sides changed an item when each added entries the other lacks, when they hold a
different start or close and this clone has not yet synced the published one, or when the
published item dropped an entry this clone saw published. Such an item stays in `conflicts` on
every sync until `--resolve ID=local|published`, repeatable, settles it:

- `local` publishes the local form in place of the published one. Another clone that saw the
  published form then reports the item as a conflict.
- `published` imports the published entries the local item lacks, appended as new local entries;
  a start or close the store already holds stays. The local entries the published item lacks
  stay and are published with it.

`--resolve` names only items the cursor holds as conflicts; any other ID refuses with
`work-resolve-unneeded`, whose `reason` names it, before any Git work. A resolved item stays held
until the sync that applies it publishes: a sync that fails after applying it reports the item as
a conflict again, and the next `--resolve` applies it again. A resolution whose item's work file on
main does not match is not applied.

The clone's cursor, `.coordination-kit/work-sync-<hash>.json`, records the tip it last saw and, as
`conflicts`, the items that stay conflicts until resolved.

A fresh branch's root commit records the previous tip in a `Coordination-Kit-Previous-Tip: <sha>`
trailer. After a restart the old journal still says which published entries this clone saw. A
branch that no longer contains the cursor's tip refuses with `work-journal-diverged` unless its
root commit records that tip, or a later tip that contains it, and a local item that breaks the
journal's rules refuses with `work-journal-invalid`, whose `reason` names where it was read (the
local store or the merged journal), the item and the rule.
Git failures are `work-remote-unreachable` (transient, exit 1) when a fetch or push could not reach
the remote, `work-remote-denied` when the remote refused the credentials or access,
`work-push-unconfirmed` (transient, exit 1) when the branch kept moving through three attempts to
fetch, reconcile and push, and `work-git-failed` otherwise. Their `reason` names the Git command
and Git's first `fatal:` or `error:` line, without credentials in a URL. The
[transitions](#sync-after-a-transition) classify the same failures. See
[share work through Git](../guides/standalone.md#share-work-through-git).

## Store

### store rebuild

```text
coordination-kit store rebuild
```

Verifies the event hash chain and recreates every projection from the events. Prints
`{schema, events, head, verified}`, where `events` is the event count and `head` the last
`{seq, hash}`.

### store prune

```text
coordination-kit store prune
```

The one command that shrinks the store. Under the writer lock it writes the events that still carry
live state into a fresh journal, swaps it in with a rename and deletes the old one. See
[prune the store](../guides/operations.md#prune-the-store) for what stays.

- The output is `{schema: 1, events: {before, after}, head}`. `head` is the new journal's last
  `{seq, hash}`.

A store open in another process reads the new journal on its next read. An interrupted prune leaves
the old or the new journal whole, and the next command finishes or discards the swap.
