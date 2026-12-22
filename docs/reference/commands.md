# Commands

Coordination Kit follows the shared [CLI principles](cli.md): one grammar, the same global
options, output and error format, and one vocabulary across the kits.

`coordination-kit --help` shows examples and the topics. `coordination-kit help work` lists a
topic's verbs, and `coordination-kit help work list` or `coordination-kit work list --help` prints
one command's syntax. `--help` or `-h` anywhere before `--` prints the help of the command or topic
the other words name. A missing command, a topic without its verb and an unknown command word are
usage errors that name the problem and the help to read.

## Usage

The `@andornaut/coordination-kit` package exposes the CLI as `dist/cli.js`. It uses Git and
`flock`, and `gh` for the optional CI wait of [work verify](#work-verify).

### Global options

Every command accepts these options once each, anywhere before `--`. `--root` and `--format` take
their value as `--NAME VALUE` or `--NAME=VALUE`.

| Option                | Meaning                                                                                     |
| --------------------- | ------------------------------------------------------------------------------------------- |
| `--root DIR`          | The root, else a nonempty `COORDINATION_KIT_ROOT`, else the working directory.              |
| `--format json\|text` | JSON by default. `text` prints the form for people where a command has one, today `status`. |
| `-h`, `--help`        | The help of the command or topic the other words name.                                      |
| `--version [--json]`  | The version; with `--json` or `--format json`, `{"schema":1,"version":V,"distSha256":H}`.   |

`--format` takes only `json` or `text`; any other value, and `text` for a command without a text
form, is a usage error. `help [WORDS...]` prints the help the words name.

### Root

Every command reads one root: the directory holding `coordination-kit.json`, chosen by `--root`.
App files come from each app's configured [path](configuration.md#apps-and-roles) under the root.

### Identity

The caller is the calling session's [registry binding](registry.md): the role whose conversation on
its effective harness equals `CLAUDE_CODE_SESSION_ID` or `CODEX_THREAD_ID`. A Claude subagent
shares its parent's session ID. A Codex child thread acts as its nearest spawn ancestor bound on
Codex, as its rollout under `$CODEX_HOME/sessions` (default `~/.codex/sessions`) records it. A
plain shell, with neither variable set, is the operator, recorded as the reserved role
`coordination-kit/operator`. No command takes an identity flag.

- Writes are attributed to the actual caller. A session caller must own what it changes
  (`not-owner`, `not-recipient`); the operator may act on any record.
- `role join`, `msg inbox`, `question open`, `handoff ready` without an address and `wake serve`
  need a session and refuse a plain shell with `session-required`.
- A session that matches no registered role is `caller-unbound`. With both session variables set,
  or a conversation bound to several roles, the caller is `caller-ambiguous`.
- A handoff target is a session whose conversation a target
  [role join](#role-join) recorded for a role in an open (`preparing` or `sent`) handoff to the
  session's harness, and which the registry still holds for that role on that harness. It acts as
  the role only in [msg send](#msg-send) (verified, from the role), `msg inbox --peek`,
  [handoff ready ADDRESS](#handoff-ready) for its own role, and [handoff send](#handoff-send) and
  [handoff complete](#handoff-complete) of its own handoff. Every other command that acts as the
  role, including `msg inbox` collection, `msg close` and `handoff cancel`, refuses it as
  `caller-unbound`, as does `handoff ready ADDRESS` for another role. If completion is interrupted
  after the registry selects the target harness, the open handoff still limits the target to these
  commands. Retry `handoff complete` to finish activation. Read-only commands need no identity.

Vibe's `VIBE_SESSION=1` identifies the Mistral harness only. A Vibe caller needs an active
marker matching its live `vibe-rs` ancestor, native UUID, role and checkout. Unverified callers
are `caller-unbound`; a simultaneous Claude or Codex session ID is `caller-ambiguous`. Mistral inbox wakes are
`guarded` with `manual-inbox-required` when the binding and other guards clear. Pending originals
remain in the inbox. Mistral AI review is unsupported; the review model map accepts Claude and Codex.

`msg send --from ADDRESS` is the one command that names its sender; see [msg send](#msg-send).

### Addresses

An address is `APP` or `APP/ROLE`. `APP` means every role of the app, including roles added to its
configuration later; `APP/ROLE` means that one role. A single-role app has one unnamed role,
addressed and stored as `APP`, so `APP/ROLE` is refused for it. Where a value must name exactly one
role (`msg send --to` and `--from`, `role join`, `handoff ready`, a work file's `owner` and
`--owner`), `APP` of an app with several roles is refused: `msg send --to`, `role join`
and `handoff ready` refuse it with `role-ambiguous`, and `msg send --from` with `sender-invalid`.
`msg send --to APP --default-role` and `role join APP --default-role` name the app's
[default role](configuration.md#apps-and-roles), which for a single-role app is its only role;
`--default-role` with `APP/ROLE` is a usage error. App IDs and role names are slugs; see
[apps and roles](configuration.md#apps-and-roles). A malformed address, including `APP/*`, is a
usage error (exit 2); a well-formed one that names no configured role is a refusal (exit 3,
`address-unknown` where the command has no more specific code). The exceptions are `msg send --from`
and `msg history`, which take the address of an app the configuration does not declare as a
declared sender label.

A work item is `APP:WORK_ID`, or `WORK_ID` alone for the app holding the working directory, else the
only app. Every work reference takes this form: the item of a `work` verb, `--work`, `--depends-on`,
`--parent`, `--dependency`, `--replacement` and `msg close --continue work:...`. A hold target
always names the app, because a bare slug is an address. A work file's `owner` and `--owner` are
addresses of the item's app.

### Durations

An option that takes a length of time takes a whole number with a unit, `ms`, `s`, `m` or `h`,
such as `30s`, `15m` or `2h`, or `0`. Any other value is a usage error.

### Output and exit status

Commands print one JSON object on stdout, whose first key is `schema`, with three exceptions: `status --format text`, the
one form for people; [work file](#work-file), which prints a work file's path; and `--version` without `--json`, which prints the
version. Validation results, from [check](#check) and [role check](#role-check), report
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
stderr: [check](#check) and [role check](#role-check) with problems,
[work ai-review](#work-ai-review) with findings or `needs-decision`,
[work verify](#work-verify) with CI runs that have not passed, and
[work sync](#work-sync) with conflicting or invalid items, and each
[work transition](#sync-after-a-transition) whose sync needs handling. [status](#status) exits 0 whenever it prints a report and
marks a partial one with `complete: false`. Retry only a transient exit 1, which prints on stderr. A refusal line may add
`reason`, a short hint such as `{"error":"session-held","reason":"phase held"}`; `question answer`
also adds `pending`, and `role retire` adds `app` and `blockers`.

These codes are transient and exit 1 rather than 3:

| Code                                            | Cause                                                                     |
| ----------------------------------------------- | ------------------------------------------------------------------------- |
| `journal-busy`                                  | The store is locked by another writer.                                    |
| `registry-unavailable`, `registry-conflict`     | The registry cannot be read, or changed during the command.               |
| `app-git-failed`                                | Git could not read an app's checkout; `reason` names the failure.         |
| `config-conflict`                               | `coordination-kit.json` changed during `role rename` or `role retire`.    |
| `forge-cli-unavailable`, `forge-request-failed` | The forge CLI is missing or its request failed.                           |
| `work-remote-unreachable`                       | `work sync` could not reach the remote.                                   |
| `work-push-unconfirmed`                         | The journal branch kept moving while `work sync` pushed.                  |
| `status-incomplete`                             | A source of `work list` was unavailable; the report on stdout is partial. |
| `ai-review-provider-failure`                    | The reviewer could not be run.                                            |

Every other refusal code exits 3. Besides each command's own codes, any command may refuse with
`config-missing` (the root has no `coordination-kit.json`; `reason` is its expected path),
`config-invalid` (it does not parse or validate), `registry-missing`, `registry-invalid`, `registry-role-unconfigured`, `app-unavailable`
(an app's directory is missing or outside its checkout), `address-unknown`, `app-unknown`,
`role-unregistered` or `app-primary-root-required`. The `reason` of `config-invalid` and
`registry-invalid` lists each problem, such as `/apps/sample/path: is required`, separated by
semicolons.

Options parse strictly. An unknown option, a missing or blank value, an extra positional argument
or a single-value option given twice is a usage error. Only options shown with `...` repeat.

`--version` prints the version. In `{"schema":1,"version":V,"distSha256":H}`, `H` is the sha256 of
the running `dist/cli.js`, or 64 zeros from source.

## Setup

### init

```text
coordination-kit init [--app ID] [--name NAME] [--short SHORT] [--role ROLE ...]
```

Sets up the primary checkout as a standalone root with one app: writes `coordination-kit.json` with one app at
`.` (its ID from `--app`, else the checkout directory name; several roles from `--role`, the
first as `defaultRole`, else a single-role app). Supply `--short` for an ID over eight characters
and `--name` for an ID over 32 characters; see [app name limits](configuration.md#apps-and-roles).
It creates the registry and `docs/work/`, and prints
the `defaultRole`, the `role join` command for each role and a `work list` command in
`scaffold.next`, spelled with the running CLI entry and the absolute root. Unless the root `AGENTS.md` is tracked,
it writes a managed `coordination-kit: standalone` section there and, when Git does not already
ignore the file, appends `/AGENTS.md` to `.git/info/exclude`. `scaffold.instructions` reports
`{action, content, path}`, where `action` is `create`, `update`, `preserve` or
`preserve-tracked`, and `scaffold.localExclude` is the exclude file it appended to, or `null`.
With several roles it also writes placeholder [role instructions](configuration.md#instructions)
`docs/roles/<role>.md`, in the default instructions root, for each role that has none; a
single-role app gets none. `scaffold.roleInstructions` lists each file as
`{role, path, action}`, where `action` is `create` or `preserve`; an existing file is never
changed. The managed section gives the exact command prefix, `node <entry> --root <root>` with the
running CLI entry and the absolute root, because a shell function such as `ck` does not persist
between an agent's commands. Each [role join](#role-join) refreshes an existing section, so it
follows a kit upgrade without rerunning `init`.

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
matter in the working tree, and local links in the app's `docs/` and
top-level Markdown at `HEAD` (finished work files are records and are not checked). Run from a
linked worktree of an app's checkout, it reads that worktree's work files and documentation for
each app in the checkout; every other app, and every app from anywhere else, is read from its
primary checkout. Configuration, role instructions and remotes are always the root's and the
primary checkout's. Prints

```text
{schema, ok,
 apps:     [{app, path, checkout, revision, dirty, workItems}],
 problems: [{code, message, path, line?, subject}],
 warnings: [{code, message, path}]}
```

and exits 1 when there is any problem, 2 on a usage error. `checkout` is the absolute path of the
checkout the app's files were read from, null when the checkout cannot be read. `revision` is the
`HEAD` of that checkout the documentation was read at and `dirty` whether tracked files differ from it. Each problem's
`subject` is its app ID and its `path` is relative to that app. The work-file rules and their
codes are in [work files](work-files.md#check). Local links and anchors in the documentation must
resolve (`broken-link`, `broken-anchor`); an app checkout or committed documentation that cannot
be read is `app-unavailable` or `docs-unavailable`. `warnings` lists each deprecated configuration key as
`{code: "config-deprecated", message, path: "coordination-kit.json"}`; a warning does not fail the
check. An app other than the root
that has its own `coordination-kit.json` is an `app-root-conflict` problem; see
[one root per app](configuration.md#one-root-per-app). Each role the app declares in `roles` needs
its own [instructions](configuration.md#instructions): when its file or the root directory is
missing, an `instructions-missing` problem; when its file is also an app's instructions, an
`instructions-name-conflict` problem. Their `path` is the file, and each message names the role.
An app without declared roles needs no role instructions, and app instructions are never a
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

Read-only report of what needs attention in every configured app, or in one app (`APP`) or role
(`APP/ROLE`): pending questions, unread originals with their wake evidence, active holds, stale
channel servers and whether workspace wakes are paused. It reads the store and the configuration once, runs no Git command and uses no
network. An absent store reports `absent`. [work list](#work-list) lists the work items and
[work show](#work-show) prints one.

Stdout is one JSON object, schema 3; field order is not significant.

```text
schema            3
root, store       {status: available | absent | unavailable, reason?}; reason is the store's
                  refusal code, or store-unreadable for any other failure
filters           {address}
pendingQuestions  [{id, role, title, work, options, state, openedAt, decision, ...}]
unread            [{id, from, to, wake}]
activeHolds       [{id, role, scope, source, reason, state, setAt, releasedAt}]
staleChannels     [{role, wake, at}]: roles whose latest wake was guarded with
                  channel-server-stale; reconnect the channel (/mcp) or restart the session
complete          false when a source, such as the store, could not be read: the report is partial
wakes             {paused}: whether workspace wakes are paused (wake pause)
```

`--format text` prints the wake pause, pending questions, unread originals, active holds and any
stale channel servers.

The command exits 0 whenever it prints a report, partial or not; `store.reason` names why the store
could not be read. Without a report it refuses: an unknown app or role is `address-unknown`, and a
root without configuration is `config-missing`. A malformed address is a usage error (exit 2).

## Roles and wakes

### role join

```text
coordination-kit role join [ADDRESS]
coordination-kit role join ADDRESS --default-role
coordination-kit role join ADDRESS [--default-role] --replace
coordination-kit role join ADDRESS --mistral-hook [--replace]
```

Binds the calling session to the addressed role, or resumes the session's existing binding without
an address, then records the session start and prints the binding, registry phase, counts of
pending questions, active holds and open messages, and open handoffs. The address is
`APP/ROLE`, `APP` of a single-role app, or `APP --default-role` for the app's default role; `APP`
alone of an app with several roles is `role-ambiguous`, and `--default-role` with `APP/ROLE` or
without an address is a usage error.

- A role with no conversation on its effective harness is bound to the session, and the session's
  harness becomes the role's harness. An open handoff to the joining harness records the target
  instead and keeps the source harness effective until completion. The first bind creates the registry.
- The registry stores no directory for the role: it works in its app's directory in the primary
  checkout ([role directories](configuration.md#role-directories)), whatever directory the session
  joins from, including a linked worktree.
- A role bound to another conversation on the session's harness is `role-bound`, unless a Claude
  transcript proves the session was cleared from that binding with `/clear` (the output adds
  `rotation: {"from": OLD_ID, "revision": N}`), or `--replace` takes it over (the output adds
  `replaced: {"from": OLD_ID, "revision": N}`). Use `--replace` from a new session when the bound
  session has ended; it does not check that the old conversation is gone, and the fence refuses
  the old conversation from then on. The `session.started` event records the replaced ID as
  `replaced` in both cases. A rebind of a role in an open handoff is `role-in-handoff`.
- A role bound on the other harness moves only through a handoff: when an open handoff moves it to
  the session's harness, the session becomes the role's conversation on that harness and is
  recorded as the handoff's target (a `handoff.target` event), and the role stays on its source
  until [handoff complete](#handoff-complete), which starts the target's session. The output is
  `{schema, role, harness, conversation, bound, registry: {revision}, handoff: {id, state}}`, where
  `bound` is true when this join recorded the target. Another session already recorded as the
  target in this handoff is `handoff-target-bound`; `--replace` takes the target over and adds
  `replaced: {"from": OLD_ID}`. Without such a handoff it is `role-bound`, or
  `replace-other-harness` with `--replace`.
- A session bound to another role is `caller-bound`. An address for a role the configuration does
  not declare is `role-unconfigured`. A held role is `session-held`. A registry changed since the
  read is `registry-conflict`; run the command again.
- Each `role join` overwrites the managed skills `coordination-lifecycle` and
  `coordination-session` from the installed kit in the app's directory in its primary checkout,
  for every harness: each skill once at `.agents/skills/<name>/`, removing files the kit no longer
  bundles. The project commits them like its other skills; the
  [reviewer skill](../guides/ai-review.md#name-the-reviewer-skill) is a global skill.
- Claude Code reads the same skills through the project's link `.claude/skills` to
  `../.agents/skills`, which the project commits. When `.claude/skills` is missing, `role join`
  creates the link; a link that resolves to `.agents/skills` stays as it is.
- `role join` checks the layout once the role is known and installs the skills before it writes
  the registry or the store. It refuses with `skills-layout-invalid` when `.claude/skills` is a
  folder, a file or a link to anywhere else, or when `.agents`, `.agents/skills`, a managed skill
  folder or `.claude` is not a folder; `reason` names the path and the fix. Nothing is written. Any
  other install failure, such as a missing app directory, refuses with `skills-install-failed`;
  skill files already written stay, and the registry and store are unchanged.
- `skillSync`, `{updated, linked}`, lists the skills the join wrote and whether it created
  `.claude/skills`, and is absent when nothing changed. Managed skills are
  kit-owned: edit them in the Coordination Kit repository, never in place.
- In a standalone root, `role join` refreshes the managed `coordination-kit: standalone` section
  of the root's untracked `AGENTS.md` with the content [init](#init) writes, including the
  running CLI entry and the absolute root. Only the lines between the markers change, in the
  file's newline style. It never creates the file or the section, never changes a tracked file
  and never edits `.git/info/exclude`. `instructions`, `{path, action}`, reports `update`,
  `unchanged`, `skipped` (no file, no section, a tracked file or a shared workspace) or
  `markers-invalid` (markers that are not one valid pair, left as they are; the join proceeds).

### role mistral-session-end

```text
coordination-kit role mistral-session-end ADDRESS
```

Vibe's main `session_end` hook passes its native JSON on stdin. Coordination Kit marks the exact
matching process-generation, role and conversation marker inactive, retaining its predecessor
for a subsequent clear. A delayed end for another conversation has no effect. The response is
`{schema:1, role, conversation, retired}`, with `retired` true only if an active marker changed.

The main `session_start` hook invokes `role join ADDRESS --mistral-hook` with its JSON on stdin.
The hook must identify a root session, exact configured checkout and live `vibe-rs` ancestor.
A verified `/clear` on the same process replaces the previous binding only if it still matches.
Only a successful join writes a new marker. An unsuccessful start leaves any previously
successful predecessor inactive. An authorized managed replacement adds
`--replace` to the startup hook and follows the normal replacement rules. A second live active
marker for the same native UUID blocks identity until the ambiguity clears. Ordinary `role join`
output is returned.

### role rebind

```text
coordination-kit role rebind ADDRESS --from OLD_UUID --to NEW_UUID
```

Rebinds a Codex role after Workspace Kit has proved a reset (`/clear` or `/new`) in the role's
managed pane. Run as the operator or the role's directly bound session. The two IDs must be
canonical, distinct UUIDs. The source must be the role's current Codex binding, with no open
handoff, and the target must be an unnamed, loaded root thread with no other role binding it.
Coordination Kit reads the exact source and target threads in the role's checkout or its
`codexNativeCwd`, then verifies the target with `thread/loaded/list` before changing the registry under
its revision lock. A target with a native project must match the source project. A fresh
ungrouped target is permitted; Workspace Kit can attach it to the source project afterwards.

The response is `{schema, role, harness, conversation, bound, replaced: {from, revision},
registry: {revision}, seq, duplicate}`. A change has `bound: true`, `duplicate: false`; an
exact retry has `bound: false`, `duplicate: true` and returns the recorded session sequence,
or the current session sequence if pruning removed the original receipt.
Retries require the target to be the current binding and the source to be its last recorded
reset predecessor. A retry can repair a missing session event after a registry write.
Holds, questions, work and other role fields are preserved. Workspace Kit owns the pane proof
and title repair. An unproved thread is `rebind-thread-unverified`, an unavailable native probe
is `rebind-native-unavailable`, and a changed source is `rebind-source-mismatch`.

### role list

```text
coordination-kit role list [ADDRESS...]
```

Prints the registered roles, or those the addresses select, with their launch facts, from the
[registry](registry.md). `APP` selects every role of the app; without an address, every
registered role is listed. Needs no session and works while roles are held. An unknown app or
role is `address-unknown`; an address none of whose roles is registered is `role-unregistered`; a
malformed address exits 2. `revision` is the registry revision. `root` and `stateDir`, Coordination
Kit's own state folder, are absolute paths with links resolved; other kits derive their state
folders from `root` as `<root>/.<kit>/` ([kit state](configuration.md#kit-state)).

```text
{schema, revision, root, stateDir, codexControlSocket,
 apps:  [{app, path, branch, short, name, instructions}],
 roles: [{address, app, short, role, default, harness, conversations: {claude, codex, mistral}, clearedFrom, codexResetFrom, mistralSession, cwd, codexNativeCwd, claudeLaunchCwd, instructions}]}
```

`short` and `name` are the app's configured [short and display names](configuration.md#apps-and-roles),
each defaulting to its ID; a role reports its app's `short`. `role` is null for a single-role app. `cwd` is where the
role works, its app's directory in the app's primary checkout
([role directories](configuration.md#role-directories)), reported whether or not it exists.
`codexNativeCwd` is the saved directory used for Codex grouping. It is `root` for apps with one
configured role and `cwd` for apps with multiple roles. `claudeLaunchCwd` follows the same rule and
is where a launcher starts the role's Claude session, so the Claude app groups it by workspace.
Coordination Kit identifies a Claude session by its conversation, so one started in either directory
is the role's session, and no role is inferred from the directory. An app's
`instructions` are its [app instructions](configuration.md#instructions), which apply to every role
of the app; a role's `instructions` are the declared role's own, null for the one role of an app
without `roles`. Each is null when the file is missing. A session's instructions are the app's
followed by the role's own. `codexControlSocket` is the control socket path when any registered
role is on Codex or has a Codex conversation, else null; an invalid
[socket setting](#codex-control-socket) refuses `codex-control-socket-invalid`, whose `reason`
names the setting. A role's `conversations` include a handoff target's. `mistralSession` is `{nativeId,cwd,pid,startTime}` for exactly one live active marker matching
the role's registered Mistral conversation, including a handoff target, or `null`.
Both lineage arrays are always present. `codexResetFrom` lists proven Codex reset predecessors,
oldest first. `clearedFrom` is the
role's [clear chain](registry.md#clear-chain): the IDs its Claude binding was cleared from,
oldest first, or `[]`; it is present for every role. An app's `branch` is its
checkout's [default branch](configuration.md#remote-and-default-branch). All paths are absolute.

### role check

```text
coordination-kit role check [ADDRESS...]
```

Checks each registered role, or each addressed role: is it bound, does its harness have that
conversation (a Claude transcript, or a Codex thread read through the control socket), and does
the Codex control socket answer. Sends nothing and needs no session. Prints

```text
{schema, ok, revision,
 roles:    [{address, harness, conversation, bound, exists, socket}],
 problems: [{code, message, subject}],
 warnings: []}
```

with at most one problem per role, its address as `subject`. The codes are `role-unregistered`,
`role-unbound`, `conversation-missing`, `conversation-unknown` (the harness could not be read) and
`codex-socket-unavailable`. `bound` is true when the role has a conversation on its effective
harness. `exists` is whether the harness has that conversation, null when unknown or unbound.
`socket` is whether the Codex control socket answered, null for Claude and an unbound role. Claude
roles are checked against the transcripts under `$CLAUDE_CONFIG_DIR/projects`, else
`$HOME/.claude/projects`; Codex roles share one control connection, opened only when a selected
bound role is on Codex. Exits 0 when there is no problem, else 1 after the report. An unknown app
or role is `address-unknown`, and a missing registry `registry-missing`.

Coordination Kit owns what needs a conversation ID: binding with `role join`, `role list`,
`role check` and handoffs. Workspace Kit owns what needs a process or a terminal pane, so neither
command reports process or pane facts.

#### Codex control socket

Wakes, `role list` and `role check` use `$CODEX_CONTROL_SOCKET` when it is set, else
`$HOME/.codex/app-server-control/app-server-control.sock`. Selection reads nothing. A set
`CODEX_CONTROL_SOCKET` that is not a nonempty absolute path, or a relative `HOME` without it,
never falls back to the default: `role list` refuses with `codex-control-socket-invalid` when it
would report the socket, and `role check` reports each bound Codex role as
`codex-socket-unavailable`.

### role rename

```text
coordination-kit role rename FROM TO
```

Renames an app (`role rename OLD NEW`, where a bare name is the app itself, not its default role)
or one role of an app (`role rename APP/OLD APP/NEW`) everywhere in one step:

- `coordination-kit.json`: the app key, or the role in `roles` and `defaultRole`.
- The store: a `name.renamed` event in the journal. Events keep the names they recorded and read
  under the new one: messages, questions, holds, handoffs, sessions, work records and their
  owners, and `FROM:WORK_ID` references in hold targets, links and transfers.
- The registry's role keys, app operations, bus owners and transfer roles, keeping each binding.
- Each work file in an app's working tree whose `owner` names the former identity.

Other kits' state folders keep their paths. Commit `coordination-kit.json` and the rewritten work
files afterwards. Until then, a committed work file's `owner` that names the former identity
resolves to the new one through the store's renames. The former name addresses nothing and is
never configured again.

- The operator or a session of the renamed app may rename; another session is refused with
  `rename-not-authorized`.
- An app with a role, two roles of different apps, `APP/*` and `FROM` equal to `TO` are usage
  errors.
- Refusals (exit 3): `rename-reserved`, either name is `coordination-kit/operator` or
  `coordination-kit/watchdog`; `rename-unknown`, `FROM` is not configured, or was renamed to
  another name; `rename-target-exists` with `TO` as `reason`, `TO` is configured, is a former
  name or is a [retired](#role-retire) app; `rename-handoff-open` with the role, a renamed role is
  in an open handoff or an unfinished registry transfer.
- `config-conflict` and `registry-conflict` (exit 1): the configuration or registry changed
  during the command; run it again.

The configuration is written first and the journal last. When the command stops in between, run
it again: with `TO` configured and `FROM` not, it finishes the registry, the work files and the
journal record and reports `resumed: true`. Prints `{schema, kind, from, to, roles: [{from, to}],
config, registry: {revision} | null, workFiles: [{path, from, to}], resumed}`.

### role retire

```text
coordination-kit role retire APP
```

Removes an app from this root, for an app that has moved to another root or ended:

- `coordination-kit.json`: the app's entry.
- The registry: the app's role keys and `operations` entry, and its roles in transfers.
- The store: an `app.retired` event with the app and its role keys. The app's history stays in the
  journal and reads as before; [work list](#work-list) omits its records, and a send to it is
  refused with `recipient-unregistered`, as for any address the configuration does not name.
- The state directory: the roles' channel status and wake files, which the channel server and
  wakes write again for a configured role.

Work files, instructions files and the app's checkout are unchanged. The app may be configured
again, in this root or another: its history then reads again, and a later retirement records
another event.

- Only the operator or a session of the app at `.` may retire; another session is refused with
  `retire-not-authorized`. `APP/ROLE` is a usage error.
- Refusals (exit 3): `retire-unknown`, `APP` is not configured and nothing remains of an earlier
  retirement; `retire-root-app`, `APP` is the app at `.`; `retire-bus-owner`, a role of `APP` owns
  another app's bus, with `reason` `ROLE owns OTHER`.
- `retire-blocked` (exit 3) names everything that keeps the app from retiring. `reason` lists
  each blocker as `KIND ID`, and the line adds `app` and `blockers`, each `{id, kind, settle}`
  where `settle` says how to clear it:

  | Kind              | ID            | Blocks while                                                                      |
  | ----------------- | ------------- | --------------------------------------------------------------------------------- |
  | `session`         | `ROLE`        | The role's session runs: see below.                                               |
  | `session-unknown` | `ROLE`        | The Codex control socket does not answer, so whether the session runs is unknown. |
  | `hold`            | hold ID       | An active hold is owned by a role of the app or holds one, the app or its work.   |
  | `question`        | question ID   | A role of the app has a pending question.                                         |
  | `handoff`         | handoff ID    | A role of the app is in an open handoff.                                          |
  | `message`         | message ID    | A message to a role of the app is not closed, collected or not.                   |
  | `work`            | `APP:WORK_ID` | A work item of the app, or owned by one of its roles, is started and unfinished.  |
  | `work-file`       | `APP:WORK_ID` | The journal closes an item whose committed work file is still open.               |

  The journal stays in this root, so an item closed only there would read as open in the next one.
  Commit the status that `settle` names on the app's default branch.

  A session runs on the role's effective harness when: on Claude, the PID in the role's channel
  status file is alive and its command line is still the recorded channel server's; on Mistral, a
  live session marker names the role's conversation; on Codex, the app server lists the role's
  thread as loaded.

  ```json
  {
    "error": "retire-blocked",
    "reason": "hold h-1; work game:g-0001",
    "app": "game",
    "blockers": [
      { "id": "h-1", "kind": "hold", "settle": "hold release h-1" },
      {
        "id": "game:g-0001",
        "kind": "work",
        "settle": "work verify game:g-0001, or work cancel game:g-0001"
      }
    ]
  }
  ```

- `config-conflict` and `registry-conflict` (exit 1): the configuration or registry changed
  during the command; run it again.

The command records the retirement in `.coordination-kit/retire/APP.json` before it writes the
configuration, then removes the app from the registry, records the event last and removes the
record. When it stops in between, run it again: with the record present it finishes the
registry, the event and the files and reports `resumed: true`. An app removed from the
configuration by hand while the registry keeps its keys retires with the checks above. Prints
`{schema, app, roles, config, registry: {revision} | null, event: {key, seq}, removed, resumed}`,
where `removed` lists the files removed.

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

Resumes workspace wakes and prints `{"schema": 1, "paused": false}`.

### wake serve

```text
coordination-kit wake serve [--poll DURATION]
```

The stdio MCP server a Claude session starts from its MCP configuration. It serves the role bound
to the session's `CLAUDE_CODE_SESSION_ID`, or the role its `/clear` lineage reaches, and emits one
notification per wake of that role. A process without a Claude session is refused with
`session-required`. `--poll`, a positive [duration](#durations), defaults to `5s`. See [wake channel](messages.md#wake-channel).
After an install the server
[replaces itself](messages.md#replacement-after-an-install) with the new CLI. Wakes for a server that has
not are guarded with `channel-server-stale`; see
[stale channel server](messages.md#stale-channel-server).

## Messages

### msg send

```text
coordination-kit msg send --to ADDRESS [--default-role] [--from ADDRESS] [--key KEY] --body-file FILE [--link KIND:ID ...]
coordination-kit msg send --to ADDRESS [--default-role] [--from ADDRESS] [--key KEY] --body TEXT [--link KIND:ID ...]
```

Stores a message for the one registered role `--to` names, then attempts one guarded wake. The
recipient is `APP/ROLE`, `APP` of a single-role app, or with `--default-role` the default role of
`APP`; `--to APP` of an app with several roles is `role-ambiguous`. The sender is the session's
binding or a [handoff target](#identity)'s role, the operator at a plain shell, or the address
`--from` names, which need not be configured
or registered: a configured app's address must name one of its roles, and any other well-formed
address except a reserved `coordination-kit` one is a declared sender label. `--key` makes a
retry the same message. `--body-file` is read relative to the working directory and must be UTF-8.
`--link` values are `KIND:ID`, such as `work:ck-0017`; the kind ends at the first `:`. Prints
`{schema, message, duplicate, wake}`, and exits 0 for a stored message or a duplicate. See
[send a message](messages.md#send-a-message) for keys, attribution and the refusal codes.

### msg inbox

```text
coordination-kit msg inbox [--all] [--peek]
```

Collects the session role's open messages with their bodies and records delivery: it marks `sent`
messages `delivered`, clears the role's wake state and starts a new wake failure streak. The output
depends only on the open set. `--all` adds closed messages. `--peek` prints the same listing and
records nothing, so it works while the role is held. Prints `{schema, role, count, messages}`.

### msg show

```text
coordination-kit msg show ID
```

Prints one message with its body, its first wake and its latest wake diagnostics (`outcome`,
`reason`, `blocker`, `nextAction`) for any caller, a plain shell included, and records nothing.

### msg close

```text
coordination-kit msg close ID [--work [APP:]WORK_ID] [--superseded-by ID] [--question SAFE_ID] [--evidence REF ...]
coordination-kit msg close ID --superseded-by ID --also ID ... [--work [APP:]WORK_ID] [--evidence REF ...]
coordination-kit msg close ID --continue work:[APP:]WORK_ID|question:ID|message:ID --evidence REF ... [--acceptance MESSAGE_ID]
```

Closes a message as handled, or as superseded with `--superseded-by`, recording `--work` as
`APP:WORK_ID`. Only the recipient or the operator closes a message (`not-recipient`).
`--question` cites the recipient's answered question linked to this message as `question:ID`
evidence. `--also` closes further originals with the same
successor and evidence in one transaction that writes nothing if any of them fails; it prints
`{schema, results}` in input order. Repeating the same close is a no-op.

`--continue` closes a collected message and records where it continues, in one write: a started
work item that is open on the default branch, whose owner becomes the new owner, a pending question
or an open successor message that links this one. It needs `--evidence` and does not combine with
`--work`, `--superseded-by`, `--question` or `--also`. A target that is not live is
`message-transfer-target-not-live`. When the new owner is not the recipient, `--acceptance` names
the owner's later message to the recipient accepting the transfer
(`message-transfer-acceptance-required` otherwise).

### msg history

```text
coordination-kit msg history [ADDRESS] [--since ISO_TIMESTAMP] [--limit N]
```

Prints `{schema, events}`: message event metadata in order, without bodies, optionally only events
touching the addressed roles. The address of an app the configuration does not declare selects the
declared `--from` sender it names. `--since` takes a date or a timestamp with a timezone, as
[work list](#work-list) does. `--limit`, 1 to 999999, keeps the first `N` events and defaults to 1000.

## Questions and holds

### question open

```text
coordination-kit question open [SAFE_ID] --title TEXT [--work [APP:]WORK_ID] [--option LABEL ...] [--message UUID] [--depends-on [APP:]WORK_ID ...]
coordination-kit question open [SAFE_ID] --title TEXT [--work [APP:]WORK_ID] --option-json JSON ... [--message UUID] [--depends-on [APP:]WORK_ID ...]
```

Records the session role's prompt before the prompt is shown. Choices are optional; when given
there are 1 to 8 (`invalid-options` otherwise), and `--option` and `--option-json` do not combine.
Each `--option-json` is one choice, a label or `{"label": TEXT, "description": TEXT}` with an
optional description.
`--message` links a collected original for a later `msg close --question`. `--depends-on` fences
those work items until the question closes and is recorded as the question's `dependsOn`, from
each supported harness; a Codex session's question also has `codex` with its thread. `--work` names the item the answer's decision line goes to, which
must belong to the session role's app (`work-app-mismatch`). Needs a session.

### question answer

```text
coordination-kit question answer SAFE_ID [--work [APP:]WORK_ID] --text TEXT [--by user|ROLE] [--supersedes D<N>] [--store-only]
coordination-kit question answer SAFE_ID [--work [APP:]WORK_ID] [--store-only]
```

Records the answer, closes the question and writes the decision line into the answer's work item,
if any: `<app path>/docs/work/<id>.md` in the main checkout of the question role's app, which must
be on the default branch. The changed work file is left unstaged. The work item must belong to that
app (`work-app-mismatch`). `--supersedes` needs `--work` when the question names no work item. On
success it attempts one guarded wake of the question's role. When an answer fails and the question
stays pending, a refusal line adds `pending: {question, wakeGuard}`, and any other failure adds a
`Hint:` line naming the question and the role whose wakes it withholds.

Every step is idempotent, so the command can be repeated:

- Repeating the same answer prints it with `duplicate: true`; a different answer is
  `already-closed`. Without `--text` the question must already be answered
  (`question-unanswered`), and `--by` and `--supersedes` need `--text`.
- `--work` supplies the work item of an answer recorded without one (`work-mismatch` once it has
  another). Until it has one, the answer's `workFile` is `pending` with the reason
  `question-work-required`.
- A repeat retries a failed or missing decision line; a line already written is left as is.
- `--store-only` permanently keeps an unnumbered answer with a work item in the store only, and
  writes no decision line (`question-already-numbered` once a line is numbered).

### question cancel

```text
coordination-kit question cancel SAFE_ID --reason TEXT
```

Cancels a pending question and attempts one guarded wake of its role.

### question list

```text
coordination-kit question list [ADDRESS] [--state pending|answered|cancelled]
```

Lists questions in opening order, optionally only those of the addressed roles, each answered one
with its decision. Prints `{schema: 1, questions: [{id, role, state, ...}]}`; `role` is the
question's address.

### hold set

```text
coordination-kit hold set [HOLD_ID] TARGET --reason TEXT
```

Sets a hold owned by the caller. `TARGET` is `APP/ROLE` for one role, `APP` for every role of the
app (scope `app:APP`, which also holds roles added to the app later), or `APP:WORK_ID` for one work
item. Without `HOLD_ID` the ID is generated as `h-<owner>-<n>`, the owner's address with slashes
and underscores as dashes. Until it is released, a hold withholds wakes of each role it holds and
refuses `work start` of each item it covers: the item itself, or any item a held role owns.
`role join` counts a role's active holds.

### hold release

```text
coordination-kit hold release HOLD_ID
```

Releases a hold. Only its owner or the operator releases it (`not-owner`). Attempts one guarded wake
of each role it held: the role of a role hold, every configured role of an app hold's app, none for
a work hold. Prints `{schema, hold, duplicate, wakes: [{role, status}]}`.

### hold list

```text
coordination-kit hold list [ADDRESS] [--state active|released]
```

Lists holds in setting order, optionally only those owned by or holding the addressed roles; an app
hold holds every role of its app. A historical hold whose target no longer maps onto a configured
app or role is still listed without the filter.

## Handoffs

A handoff moves roles from one harness to the other. See [the registry](registry.md) for the
records and holds.

### handoff open

```text
coordination-kit handoff open --harness claude|codex|mistral [ADDRESS...]
```

Opens a handoff with a generated ID `ho-<n>` to the harness `--harness` names for the addressed
roles, where `APP` names every role of the app, or without an address for every registered role not
yet on that harness. Every addressed role must be registered (`role-unregistered`), on the other
harness (`already-on-target`) and in no other open handoff (`handoff-conflict`). A bound source
or an operator can open it. An unbound target is `caller-unbound`; Workspace Kit opens it on
the authorized target's behalf from an operator context outside agent ancestry.

### handoff ready

```text
coordination-kit handoff ready [ADDRESS]
```

Records a role ready in its open handoff and sets its handoff hold. Without an address, a session
marks its own role from its own harness: the source session marks itself, a handoff target is
`not-source`, and a plain shell is `session-required`. With an address, any bound session, the
operator or the role's own handoff target can recover a role after verifying that its source
has ended or is safely parked. The event names the caller as actor. Workspace Kit verifies
source runtime facts; a timeout, exhausted quota or missing visibility alone is insufficient.
The role must be in an open handoff (`not-in-handoff`) that is still preparing
(`handoff-not-preparing`), and still on its source harness (`not-source`). Its hold withholds
source wakes, so collect any needed ephemeral source information before recording readiness.

### handoff send

```text
coordination-kit handoff send ID
```

Marks the handoff sent once every role is ready (`handoff-not-ready` otherwise; a completed or
cancelled handoff is `invalid-transition`). A target session joins with [role join](#role-join)
and the role's address on the target harness, before or after the send.

### handoff complete

```text
coordination-kit handoff complete ID
```

Makes the target harness effective for every role, records each target's session start, releases
the handoff holds and wakes each role once. Every role needs a target that a target
[role join](#role-join) recorded during this handoff and that the registry still holds
(`handoff-target-unbound`); Mistral targets also require a unique live active marker. A
conversation left on the target harness from an earlier handoff does
not count. The output adds `started: [{role, conversation, seq}]`, empty on a repeat, so the
target needs no second `role join`.

### handoff cancel

```text
coordination-kit handoff cancel ID
```

Keeps each role on its source harness, releases the handoff holds and wakes each role once. A
handoff target cannot cancel (`caller-unbound`).

### handoff show

```text
coordination-kit handoff show [ID]
```

Prints the handoff, else the latest one, with per-role ready times and recorded targets, and its
holds:

```text
{schema, handoff: {id, scope, from, to, state, openedAt, updatedAt,
                   roles: [{role, from, readyAt, hold, target}]} | null,
 holds: [...]}
```

### handoff wait

```text
coordination-kit handoff wait ID --until ready|sent|closed [--timeout DURATION]
```

Reads the store every two seconds until the handoff reaches `--until`, then prints it as
`handoff show ID` does and exits 0. `ready` is every role ready, or the handoff sent or completed;
`sent` is sent or completed; `closed` is completed or cancelled. `--timeout` is a
[duration](#durations), `10m` by default and at most `1h`; `0` reads once. On timeout it prints
the last view with `timedOut: true` and exits 1. A missing handoff is `handoff-missing`, and one
cancelled before reaching `ready` or `sent` is `handoff-cancelled` (exit 3). Needs no identity.

### Target-driven handoff

A user request authorizes the entire handoff for the selected roles and destination harness.

1. A bound source opens the handoff with `handoff open --harness H ADDRESS...`, or Workspace Kit
   opens it for an unbound target from an authorized operator context outside agent ancestry.
2. Workspace Kit launches the selected targets. Each target joins and verifies its recorded
   conversation (Vibe joins through its native startup hook).
3. Recover state from worktrees, work, questions, holds and inbox originals. Request a handoff
   note only for necessary ephemeral information. A source can send such a note with
   `msg send --to ADDRESS --key handoff-note-ID --body-file FILE` before parking.
4. A cooperating source parks at a safe boundary and runs `handoff ready`. For an unavailable
   source, Workspace Kit verifies the exact source ended or is safely parked. Its target runs
   `handoff ready ADDRESS` without requiring a response from the source. Use an authorized
   operator context for other roles. `handoff wait ID --until ready` observes readiness; a timeout
   alone is insufficient to recover a source.
5. The target rechecks scope, readiness and bindings, runs `handoff send ID` and
   `handoff complete ID`, then collects its inbox and resumes approved work subject to independent
   holds and pending questions.

## Work

A work item is described by its work file on the app's default branch (see
[work files](work-files.md)), which [work new](#work-new) writes. An absent work file is
`work-file-missing`; one that is not a regular file, lacks valid front matter or names another ID,
or that Git cannot read, is `work-file-invalid`, whose `reason` names the cause. Writes accept the
item's owner or the operator (`not-owner`). Each write prints one JSON object with `duplicate` and
the item's store `record`.

### Sync after a transition

`work new`, `start`, `block`, `unblock`, `ready`, `verify` and `cancel` add `sync` to their
output. It is null when the app does not set [`workSync`](configuration.md#apps-and-roles); the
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
`blocked`, `closedAt` and `commit`. An open item is a work file on the default branch, joined with
its [store work record](store.md), whose milestone is not `done`, `declined`, `cancelled` or
`superseded`. A store record without a work file keeps its item, except the records of an app
[retired](#role-retire) and not configured again. Prints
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

`commit` is the released commit [work verify](#work-verify) recorded for a done item, else null.
`apps` lists every configured app as `{app, name, path, checkout, roles, status, reason, main}`,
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
4. `ready`, then `in-progress`: the store recorded the item ready, or started.
5. `approved`, then `proposed` for `proposed` or any other value.

An open item is `blocked` when its store record has an open block.

### work show

```text
coordination-kit work show WORK
```

Prints `{schema, app, id, owner, workFile, record, holds}`: the item's owner, its work file's
`{path, status, title}`, its full store record, null without one, and covering holds. The
record is `{repository, id, owner, state, parent, children, startedAt, readyAt, finishedAt,
finishedStatus, successors, block, commit, dispatch?, updatedAt}`. A store record whose
work file is no longer on the default branch prints with `workFile: null`; without a record, that
item is `work-file-missing`.

### work history

```text
coordination-kit work history WORK
```

Prints a work-file item's store events in order.

### work new

```text
coordination-kit work new WORK --title TEXT --scope TEXT [--owner ADDRESS] [--ai-review required|off] [--approved REF]
```

Writes the work file of `WORK`, as `[APP:]PREFIX-NNNN`, at `docs/work/<id>.md` under the app's
path, in the caller's Git worktree when it belongs to the app's checkout, else in the checkout,
as [work files](work-files.md#new-items) describes. It writes no other file and commits nothing:
commit the file and land the commit, and the item exists once the file is on the default branch.
The file is
`status: proposed`, or with `--approved REF` `status: approved` and `approved: REF`, such as
`--approved "user, 2026-12-18"`. `--owner` takes one role of the item's app, `APP/ROLE`, or `APP`
for a single-role app; another value is `app-owner-unconfigured`. Without `--owner` the owner
is the app's default role: its configured `defaultRole`, or the only role of a single-role app.
`--ai-review` overrides the configured
[AI review](configuration.md#review) for this item. An ID with a work file on the default branch
or in the worktree is `work-file-exists`, and one the store records as work is `work-exists`.
Prints `{schema, app, id, path, status, sync}`.

### work start

```text
coordination-kit work start WORK [--parent [APP:]WORK_ID] [--dispatch SESSION_OR_CHECKOUT]
```

Starts an open item, one whose work file is `proposed` or `approved` (`work-not-open`), and
approves it. A covering work, role or app hold refuses it (`work-held`), as does a pending question
that names it in `--depends-on` (`work-question-pending`). `--parent` links the parent, an item of
a configured app whose work file is on its default branch (`parent-missing`); the item itself or a
malformed reference is `invalid-parent`, and another parent is `parent-conflict`. `--dispatch`
notes the worker's session or checkout; a different note on a repeat is `dispatch-conflict`.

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

Records the item blocked with a reason and, optionally, the address of the registered role that
can clear it (`owner-unregistered` otherwise), which gets a notice.

### work unblock

```text
coordination-kit work unblock WORK
```

Clears the item's open block.

### work ai-review

```text
coordination-kit work ai-review WORK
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
[reviewers per harness](../guides/ai-review.md#choose-reviewers-per-harness).

### work ready

```text
coordination-kit work ready WORK --summary TEXT --evidence REF ...
```

Records a started item ready for integration after its required AI review, which refuses with
`ai-review-no-reviewer` when no reviewer runs on the review's harness. Like
[work ai-review](#work-ai-review), it runs in a worktree of the app's checkout
(`work-checkout-mismatch`). `--summary` says what the
candidate does in one line, and each `--evidence` names a check that passed by reference, such as
`ci:run-42` or a URL, without whitespace (`invalid-ref`). The item records both on its
`work.ready` event, which [work history](#work-history) prints. An item started with `--parent`
notifies the parent item's owner. The item then lands through the forge or a fast-forward push of
the default branch, by the project's own procedure, and [work verify](#work-verify) closes it.

### work verify

```text
coordination-kit work verify WORK [--ci-timeout DURATION]
```

Closes an item whose work file on the app's
[default branch](configuration.md#remote-and-default-branch) is `done` or `superseded`
(`work-not-done` otherwise). A `done` item is released: its released commit, the newest commit on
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
the commit, its `state` (`failed` or `pending`) and each run's `name` and `state`, and the command
exits 1. A `superseded` item needs a successor on that branch that names it
(`successor-missing`).

### work cancel

```text
coordination-kit work cancel WORK
```

Closes a work-file item whose file on the default branch says `cancelled`.

### work sync

```text
coordination-kit work sync [APP] [--resolve ID=local|published ...]
```

Exchanges an app's work journal through its checkout's only
[remote](configuration.md#remote-and-default-branch) on the journal branch:
`coordination-kit-work` for an app at the checkout root, else `coordination-kit-work-<app>`.
`APP` defaults to the app holding the working directory, else the only app
(`work-app-required`). The app must set [`workSync`](configuration.md#apps-and-roles) to `true`;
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
  `field-invalid` for an `owner` that names no role of the app) or that cannot be read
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
live state into a fresh journal, swaps it in with a rename and deletes the old one, and removes the
Codex wake receipts a stored completion makes redundant. See
[prune the store](../guides/operations.md#prune-the-store) for what stays.

- The output is `{schema: 1, events: {before, after}, head, wakeReceipts}`. `head` is the new
  journal's last `{seq, hash}`.
- `wakeReceipts: {receipts, locks, kept}` counts the Codex wake receipts and locks under
  `wake/codex/` that the prune removed, and the wakes whose files stay (no stored completion, an
  `ambiguous` outcome or bytes that do not match the journal proof).

A store open in another process reads the new journal on its next read. An interrupted prune leaves
the old or the new journal whole, and the next command finishes or discards the swap.
