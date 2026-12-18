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
`flock`, and `gh` or `glab` for the optional forge steps of [work pr](#work-pr) and
[work merge](#work-merge).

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

### Output and exit status

Commands print one JSON object on stdout, whose first key is `schema`, with three exceptions: `status --format text`, the
one form for people; [work file](#work-file) without `--write`, which prints a proposed item's work
file as Markdown or a work-file item's path; and `--version` without `--json`, which prints the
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
[work sync](#work-sync) with conflicts. [status](#status) exits 0 whenever it prints a report and
marks a partial one with `complete: false`. Retry only a transient exit 1, which prints on stderr. A refusal line may add
`reason`, a short hint such as `{"error":"session-held","reason":"phase held"}`; `question answer`
also adds `pending`.

These codes are transient and exit 1 rather than 3:

| Code                                                   | Cause                                                                     |
| ------------------------------------------------------ | ------------------------------------------------------------------------- |
| `journal-busy`                                         | The store is locked by another writer.                                    |
| `compaction-reserved`                                  | A `store prune` holds the store until it selects its checkpoint.          |
| `registry-unavailable`, `registry-conflict`            | The registry cannot be read, or changed during the command.               |
| `app-git-failed`                                       | Git could not read an app's checkout; `reason` names the failure.         |
| `config-conflict`                                      | `coordination-kit.json` changed during [role rename](#role-rename).       |
| `app-operation-in-progress`, `codex-receipt-lock-busy` | Another process holds the operation's lock.                               |
| `forge-cli-unavailable`, `forge-request-failed`        | The forge CLI is missing or its request failed.                           |
| `forge-create-unconfirmed`, `forge-merge-unconfirmed`  | The forge did not confirm the result; read it again before retrying.      |
| `work-git-failed`, `work-push-unconfirmed`             | A Git step of `work sync` failed or its push was not confirmed.           |
| `status-incomplete`                                    | A source of `work list` was unavailable; the report on stdout is partial. |
| `ai-review-provider-failure`                           | The reviewer could not be run.                                            |
| `app-candidate-checks-pending`                         | A CI run on the candidate still ran when `work merge` stopped waiting.    |

Every other refusal code exits 3. Besides each command's own codes, any command may refuse with
`config-missing` (the root has no `coordination-kit.json`; `reason` is its expected path),
`config-invalid` (it does not parse or validate), `registry-missing`, `registry-invalid`, `registry-role-unconfigured`, `app-unavailable`
(an app's directory is missing or outside its checkout), `address-unknown`, `app-unknown`,
`role-unregistered`, `app-primary-root-required`, `workspace-state-conflict` (an unfinished
layout migration left state in `var/`) or `external-state-root` (the state directory holds a pointer
to an external state root; see [kit state](configuration.md#kit-state)). The `reason` of `config-invalid`
and `registry-invalid` lists each problem, such as `/apps/sample/path: is required`, separated by
semicolons.

Options parse strictly. An unknown option, a missing or blank value, an extra positional argument
or a single-value option given twice is a usage error. Only options shown with `...` repeat.

`--version` prints the version. In `{"schema":1,"version":V,"distSha256":H}`, `H` is the sha256 of
the running `dist/cli.js`, or 64 zeros from source.

## Setup

### init

```text
coordination-kit init [--app ID] [--role ROLE ...]
```

Sets up the primary checkout as a standalone root with one app: writes `coordination-kit.json` with one app at
`.` (its ID from `--app`, else the checkout directory name; several roles from `--role`, the
first as `defaultRole`, else a single-role app), creates the registry and `docs/work/`, and prints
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
between an agent's commands.

`init` never creates or edits `.gitignore`. Git must already ignore the
[state folder](configuration.md#kit-state) `.coordination-kit/`, which the store requires;
otherwise `init` refuses with `state-not-ignored` before writing anything. The `/.*-kit/` pattern
ignores every kit's state folder at the root. Ignoring `.worktrees/` too keeps the worker
worktrees [work file](#work-file) creates untracked. Rerunning `init` with the same settings is a
no-op. See [standalone projects](../guides/standalone.md).

### install

```text
coordination-kit install --archives DIR
```

Installs the tool archives the checkout's `tool-pins.json` pins from a local directory of release
archives, verifying each digest, and selects them under the ignored `node_modules/@andornaut/`. See
[install pinned archives](../guides/getting-started.md#install-pinned-archives-in-a-checkout).

### check

```text
coordination-kit check [APP]
```

Read-only validation of every configured app, or one. For each app it checks work-file front
matter and design index tables in the working tree, and local links in the app's `docs/` and
top-level Markdown at `HEAD` (finished work files are records and are not checked). It also lists
marked rules to verify against code and shortening candidates: finished items and superseded
sections. Prints

```text
{schema, ok,
 apps:     [{app, path, revision, dirty, workItems, designAreas, rules, candidates}],
 problems: [{code, message, path, line?, subject}],
 warnings: [{code, message, path}]}
```

and exits 1 when there is any problem. Each problem's `subject` is its app ID and its `path` is
relative to that app. `warnings` lists each deprecated configuration key as
`{code: "config-deprecated", message, path: "coordination-kit.json"}`. An app other than the root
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
```

Binds the calling session to the addressed role, or resumes the session's existing binding without
an address, then records the session start and prints the binding, registry phase, checkpoint path,
counts of pending questions, active holds and open messages, and open handoffs. The address is
`APP/ROLE`, `APP` of a single-role app, or `APP --default-role` for the app's default role; `APP`
alone of an app with several roles is `role-ambiguous`, and `--default-role` with `APP/ROLE` or
without an address is a usage error.

- A role with no conversation on its effective harness is bound to the session, and the session's
  harness becomes the role's harness. The first bind creates the registry.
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
  the session's harness, the session is recorded as the handoff target and the role stays on its
  source until [handoff complete](#handoff-complete). Otherwise it is `role-bound`, or
  `replace-other-harness` with `--replace`.
- A session bound to another role is `caller-bound`. An address for a role the configuration does
  not declare is `role-unconfigured`. A held role is `session-held`. A registry changed since the
  read is `registry-conflict`; run the command again.
- On a new binding, and whenever the installed CLI version differs from the last sync, `role join`
  installs or updates every managed skill (`agent-cleanup`, `coordination-lifecycle`,
  `coordination-session`, `coordination-status` and `coordination-work-review`) for the session's
  harness and reports them in `skillSync`. They go into the app's directory in its primary
  checkout. A local copy with other bytes is
  a conflict that leaves every skill untouched.

### role list

```text
coordination-kit role list [ADDRESS...]
```

Prints the registered roles, or those the addresses select, with their launch
facts. Needs no session and works while roles are held. An unknown app or role is
`address-unknown`; an address none of whose roles is registered is `role-unregistered`; a malformed
address exits 2. `stateDir` is Coordination Kit's own state
folder; other kits derive theirs from `root`. See [role list](registry.md#role-list).

```text
{schema, revision, root, stateDir, codexControlSocket,
 apps:  [{app, path, branch, short, name, instructions}],
 roles: [{address, app, short, role, default, harness, conversations: {claude, codex}, cwd, instructions}]}
```

`short` and `name` are the app's configured [short and display names](configuration.md#apps-and-roles),
each defaulting to its ID; a role reports its app's `short`. `role` is null for a single-role app. `cwd` is where the
role works, its app's directory in the app's primary checkout
([role directories](configuration.md#role-directories)), reported whether or not it exists. An app's
`instructions` are its [app instructions](configuration.md#instructions), which apply to every role
of the app; a role's `instructions` are the declared role's own, null for the one role of an app
without `roles`. Each is null when the file is missing. A session's instructions are the app's
followed by the role's own. `codexControlSocket` is the control socket path when any role uses
Codex, else null. An app's `branch` is its checkout's
[default branch](configuration.md#remote-and-default-branch). All paths are absolute.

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
`codex-socket-unavailable`. Exits 0 when there is no problem, else 1 after the report. An unknown
app or role is `address-unknown`. Process and
terminal facts belong to Workspace Kit.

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
- `.coordination-kit/handoffs/FROM`, moved to `.coordination-kit/handoffs/TO`.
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
  another name; `rename-target-exists` with the name or path, `TO` or a directory it would move to
  exists, or `TO` is a former name; `rename-handoff-open` with the role, a renamed role is in an
  open handoff or an unfinished registry transfer.
- `config-conflict` and `registry-conflict` (exit 1): the configuration or registry changed
  during the command; run it again.

The configuration is written first and the journal last. When the command stops in between, run
it again: with `TO` configured and `FROM` not, it finishes the registry, the moves, the work files
and the journal record and reports `resumed: true`. Prints `{schema, kind, from, to, roles: [{from,
to}], config, registry: {revision} | null, moved: [{from, to}], workFiles: [{path, from, to}],
resumed}`.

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
coordination-kit wake serve [--poll-seconds SECONDS]
```

The stdio MCP server a Claude session starts from its MCP configuration. It serves the role bound
to the session's `CLAUDE_CODE_SESSION_ID`, or the role its `/clear` lineage reaches, and emits one
notification per wake of that role. A process without a Claude session is refused with
`session-required`. `--poll-seconds` defaults to 5. See [wake channel](messages.md#wake-channel).
Wakes for a server whose code is no longer installed are guarded with `channel-server-stale`; see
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
binding, the operator at a plain shell, or the address `--from` names, which need not be configured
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

Prints message event metadata in order, without bodies, optionally only events touching the
addressed roles. The address of an app the configuration does not declare selects the declared
`--from` sender it names. `--since` takes a date or a timestamp with a timezone, as
[work list](#work-list) does. `--limit` defaults to 1000.

## Questions and holds

### question open

```text
coordination-kit question open [SAFE_ID] --title TEXT [--work [APP:]WORK_ID] [--option LABEL ...] [--message UUID] [--depends-on [APP:]WORK_ID ...]
coordination-kit question open [SAFE_ID] --title TEXT [--work [APP:]WORK_ID] --option-json JSON ... [--message UUID] [--depends-on [APP:]WORK_ID ...]
```

Records the session role's prompt before the prompt is shown. Choices are optional; when given
there are 1 to 8 (`invalid-options` otherwise), and `--option` and `--option-json` do not combine.
`--message` links a collected original for a later `msg close --question`. `--depends-on` fences
those work items until the question closes and is recorded as the question's `dependsOn`, from
either harness; a Codex session's question also has `codex` with its thread. `--work` names the item the answer's decision line goes to, which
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
coordination-kit handoff open --harness claude|codex [ADDRESS...]
```

Opens a handoff with a generated ID `ho-<n>` to the harness `--harness` names for the addressed
roles, where `APP` names every role of the app, or without an address for every registered role not
yet on that harness. Every addressed role must be registered (`role-unregistered`), on the other
harness (`already-on-target`) and in no other open handoff (`handoff-conflict`).

### handoff ready

```text
coordination-kit handoff ready [ADDRESS]
```

Records a role ready in its open handoff and sets its handoff hold. Without an address, the role's
own source session marks itself (a plain shell is `session-required`). With an address, any bound
session or the operator recovers a role whose source session has ended; the event names the caller
as actor. The role must be in an open handoff (`not-in-handoff`) that is still preparing
(`handoff-not-preparing`), and still on its source harness (`not-source`).

### handoff send

```text
coordination-kit handoff send ID
```

Marks the handoff sent once every role is ready (`handoff-not-ready` otherwise; a completed or
cancelled handoff is `invalid-transition`). Each target session then runs
[role join](#role-join) with the role's address on the target harness.

### handoff complete

```text
coordination-kit handoff complete ID
```

Makes the target harness effective for every role, releases the handoff holds and wakes each role
once. Every role needs a target conversation (`handoff-target-unbound`).

### handoff cancel

```text
coordination-kit handoff cancel ID
```

Keeps each role on its source harness, releases the handoff holds and wakes each role once.

### handoff show

```text
coordination-kit handoff show [ID]
```

Prints the handoff, else the latest one, with per-role ready times and its holds.

## Work

A work item is either proposed in the store with [work propose](#work-propose), or described by
its work file on the app's default branch (see [work files](work-files.md)). A proposal without a
recorded candidate whose work file with front matter reaches that branch becomes a work-file item.
An absent work file is `work-file-missing`; one that is not a regular file, lacks valid front
matter or names another ID, or that Git cannot read, is `work-file-invalid`, whose `reason` names
the cause. A Git step of a proposed-item verb that fails adds Git's error to its refusal as
`reason`, with any credentials in a URL removed. A verb that applies to one
kind refuses the other with `work-verb-unsupported`, and a proposed-item verb refuses a replaced
proposal with `work-file-authoritative`. Writes accept the item's owner or the operator
(`not-owner`). Each write prints one JSON object with `duplicate` and a work-file item's store
`record` or a proposed item's `task`.

| Proposed item                                            | Work-file item                                     |
| -------------------------------------------------------- | -------------------------------------------------- |
| `propose`, `start`, `ai-review`, `ready`, `pr`, `merge`  | `start`, `commit`, `block`, `unblock`, `ai-review` |
| `verify`, `cancel`, `replace-dependency`, `file --write` | `ready`, `verify`, `cancel`, `file`, `history`     |

### work list

```text
coordination-kit work list [TEXT]
coordination-kit work list --closed --since ISO_TIMESTAMP [--audit]
```

Lists the open work of every configured app: each item with its app, kind, owner, milestone, block
and `closedAt`, and the open imported requests no work file names. An open item is a proposed item
that is not `declined` or `cancelled`, or a work file on the default branch, joined with its
[store work record](store.md) and any imported requests that name it, whose milestone is not
`done`, `declined`, `cancelled` or `superseded`. A store record without a work file keeps its item.
Prints `{schema, status, match: null, query: null, items, requests, apps, store, complete}`.

With `TEXT`, lists the items, open or closed, whose ID or title matches it: an exact ID first, then
a normalized title, then all query tokens. Prints `{schema, status, match, query, items, apps,
store, complete}`, where `status` is `listed`, `match`, `ambiguous`, `no-match` or `unavailable`.

`--closed --since` lists the closed history: the items that closed at or after the time, and the
imported requests without a work file that closed then. A work-file item closes as `done`,
`declined`, `cancelled` or `superseded`, at the commit that set that status or its finish in the
store, whichever is later; a proposed item closes as `declined` or `cancelled`. `--since` takes a
date, read as midnight UTC, or a timestamp with a timezone, such as `2026-12-17` or
`2026-12-17T09:00-05:00`; a time without a timezone is a usage error. `--audit` keeps
user-originated work-file items (an `approved` reference that starts with `user`, or a linked
request from the user) and requests from the user. Prints `{schema, status, since, audit, items,
requests, apps, store, complete}`, with `since` normalized to UTC and each list newest first.
`--closed` takes no `TEXT`, and `--since` and `--audit` need `--closed`.

`apps` lists every configured app as `{app, name, path, checkout, roles, status, reason, main,
originMain}`. Several apps may share a checkout. `requests` lists
`{id, app, owner, state, summary, work, closedAt, ...}`. Each checkout is read through its local
[default branch](configuration.md#remote-and-default-branch) and, when present, that branch on the
checkout's only remote, with no fetch; this section writes `main` for the default branch. The command
writes nothing, exits 1 with `status-incomplete` when the store or an app is unavailable, or,
after the output, refuses with the store's own code when a retry cannot clear it, as
[status](#status) does.

#### Milestones

A work-file item takes the first milestone that applies:

1. `superseded`: front matter `superseded`, or an active work file on the default branch names it in
   `supersedes`.
2. `cancelled`, `declined` or `done`: the front-matter status.
3. `deployed`, then `landed`: deployment or landing evidence.
4. `in-progress`: front matter `approved` and started in the store.
5. `approved`, then `proposed` for `proposed` or any other value.

An item is `blocked` when its store record has an open block, or a linked imported request is
blocked or waiting.

#### Delivery evidence

An open item, and a closed item without store evidence or a store close, takes its delivery
evidence as follows. A closed item with either reports its recorded evidence as recorded and reads
no Git history or release tags for it. `merged` lands it at that commit. `published` delivers
`shipment: release`, `deployed` delivers `shipment: deployment`, either delivers undeclared work,
and `verified` evidence for the merged commit delivers `shipment: source`. The list does not check
that the merge is on the default branch or its remote branch, or that the delivery descends from
the merge. Only [work verify](#work-verify) checks those, before it closes an item.

- **Landing:** the latest `merged` stage evidence when it resolves in the history of the default
  branch or its remote branch, else the first commit on the default branch that sets the work file
  to `done`, else the oldest non-bookkeeping commit whose message names the ID or whose subject is
  the title. Bookkeeping commits change only the app's `docs/work/` and `docs/design/` or add the
  item.
- **Deployment:** `deployed` or `published` stage evidence recorded with
  [work commit](#work-commit), or, for `shipment: release`, the first release tag
  (`vMAJOR.MINOR.PATCH`) containing the landing. Store evidence is preferred to Git. A declared
  `deployment` or `release` that landed or closed as done before the store's
  [upgrade marker](store.md#upgrade-marker) counts as deployed.
- **Verification:** deployment or verified source evidence verifies a declared
  [shipment](work-files.md#close-on-shipment), as [work verify](#work-verify) requires.

### work show

```text
coordination-kit work show WORK
```

Prints the item: its owner, state, full store record and covering holds. A work-file item that
replaced a proposal adds the proposal's record as `proposal`. A store record whose work file is no
longer on the default branch prints with `workFile: null`; without a record, that item is
`work-file-missing`.

### work history

```text
coordination-kit work history WORK
```

Prints a work-file item's store events in order.

### work propose

```text
coordination-kit work propose WORK [--owner ADDRESS] --title TEXT --description TEXT [--depends-on [APP:]WORK_ID ...] [--ai-review required|off]
```

Proposes `WORK`, as `[APP:]PREFIX-NNNN`, in the store. `--owner` takes one role of the item's app,
`APP/ROLE`, or `APP` for a single-role app; another value is `app-owner-unconfigured`.
Without `--owner` the item's owner is the app's default role: its configured `defaultRole`, or the
only role of a single-role app.
`--ai-review` overrides the configured [AI review](configuration.md#review) for this item. An ID
whose work file is already on the default branch is `work-file-exists`.

### work start

```text
coordination-kit work start WORK [--parent [APP:]WORK_ID] [--dispatch SESSION_OR_CHECKOUT]
```

Starts an open item of either kind. A covering work, role or app hold refuses it (`work-held`), as
does a pending question that names it in `--depends-on` (`work-question-pending`). Starting a
proposed item approves it. For a work-file item, `--parent` links the parent, an item of a
configured app whose work file is on its default branch (`parent-missing`), and another parent is
`parent-conflict`. `--dispatch` notes the worker's session or checkout; a different note on a
repeat is `dispatch-conflict`.

### work file

```text
coordination-kit work file WORK [--design AREA] [--write]
```

Prints a proposed item's [work file](work-files.md#proposed-items) in the standard form, or a
work-file item's path. `--design` names its design area, by default the one named like the
owner's role (`invalid-design-area` for a name `check` would refuse). With `--write`, creates the
file in the item's worktree `.worktrees/<work-id>` at the checkout root, on branch `<work-id>`,
adds its row to the area's work index there and prints `{schema, app, id, path, index}`, where
`index` is the file holding the row. An existing work file, including any work-file item's, is
`work-file-exists`.

### work commit

```text
coordination-kit work commit WORK SHA [--stage implemented|merged|verified|published|deployed] [--ref REF]
```

Records a stage commit of a work-file item; the stage defaults to `implemented`. A SHA is 7 to 64
hex digits, folded to lower case. Delivery tools
record deployment with `--stage deployed` or `--stage published`, which [work list](#work-list) reads.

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
coordination-kit work ai-review WORK --head SHA [--base SHA]
```

Runs the configured [AI review](../guides/ai-review.md) of the checkout `HEAD` for a work-file
item, or of a proposed item's candidate. A work-file item's review reads the policy and the item's
work file on the app's default branch. Exits 0 when the review passes, is advisory, or is turned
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
coordination-kit work ready WORK
coordination-kit work ready WORK --branch BRANCH --head SHA [--base SHA] --summary TEXT --evidence TEXT [--refresh-policy]
```

Records a started item ready for integration after its required AI review, which refuses with
`ai-review-no-reviewer` when no reviewer runs on the review's harness. A work-file item started
with `--parent` notifies the parent item's owner. A proposed item records its candidate branch and
commits. Its work file at the head must be a valid work file for the item: `check`'s rules for one
file (`app-work-file-invalid`, with the problem codes as its reason), status `approved` or
`done` and the proposal's owner (`app-work-file-mismatch`).

### work pr

```text
coordination-kit work pr WORK [--number N]
```

Opens a pull or merge request for a proposed item's pushed candidate, or links request `N`. The
forge and project come from the checkout's remote URL.

### work merge

```text
coordination-kit work merge WORK [--ci-timeout SECONDS]
```

Merges a proposed item's approved candidate through its request, with the PR
[review](configuration.md#review) stage's GitHub `mergeMethod` when set, or by push without a PR
stage once every [CI](configuration.md#ci) run on the candidate head has passed. Before it takes
the item's lock, the push waits while a run is still running, reading the forge every 30 seconds
for up to `--ci-timeout` seconds: 1800 by default, at most 86400, and 0 reads once. GitHub's check
runs and commit statuses and GitLab's pipelines count; the latest run of each name decides. A
GitHub run passes with `success` or `skipped`, a status with `success`, and a GitLab pipeline with
`success` or `skipped`; a `manual` pipeline fails. A head without runs stays pending until 120
seconds of the wait have passed, so the forge can register its runs, and then passes; with
`--ci-timeout` 0 it passes at once, and with a timeout under 120 it stays pending. A remote that
names no forge has nothing to wait for. A failed run refuses with `app-candidate-checks-failed`, and a
run still running at the end refuses with the transient `app-candidate-checks-pending`; the
`reason` names the runs. A candidate that changed during the wait refuses with
`app-operation-in-progress`.

### work verify

```text
coordination-kit work verify WORK [--evidence REF] [--ci-timeout SECONDS]
```

Closes an item after observing its merge on the app's [default branch](configuration.md#remote-and-default-branch)
and the success of every [CI](configuration.md#ci) run on that commit, waiting for them as
[work merge](#work-merge) does; on GitLab only pipelines for the default branch count. While a
run has failed or still runs at the end of the wait, the item stays open: the report's `ci` gives
the commit, its `state` (`failed` or `pending`) and each run's `name` and `state`, and the command
exits 1. The merge and verification are recorded as stage evidence first. A `superseded` item needs a successor on that branch that names it. A declared
shipment needs its evidence (`work-shipment-unverified`), unless the item predates the store's
[upgrade marker](store.md#upgrade-marker).

For a proposed item, the landing evidence is `ci:SHA` when the merge has CI runs, else `--evidence`,
`commit:SHA` by default. The CI wait runs before the item's lock. While its runs have not passed,
the item is recorded merged but not landed, and the output adds their `ci`. `--evidence` applies
only to a proposed item.

### work cancel

```text
coordination-kit work cancel WORK [--reason TEXT]
```

Declines or cancels a proposed item (`--reason` required), or closes a work-file item whose file on
`main` says `cancelled`. The operator may cancel a proposed item whose owner is held.

### work replace-dependency

```text
coordination-kit work replace-dependency WORK --dependency [APP:]WORK_ID --replacement [APP:]WORK_ID
```

Replaces a proposed item's dependency. The operator may replace it while the owner is held.

### work compact

```text
coordination-kit work compact [APP]
```

Reduces an app's settled work to terminal receipts for synchronization, offline. Here and in
`work sync`, `APP` defaults to the app holding the working directory, else the only app
(`work-app-required`).

### work sync

```text
coordination-kit work sync [APP]
```

Exchanges an app's work journal through its checkout's only
[remote](configuration.md#remote-and-default-branch) on the journal branch:
`coordination-kit-work` for an app at the checkout root, else `coordination-kit-work-<app>`. Exit 1
with a nonempty `conflicts` array and nothing on stderr means those IDs were isolated and the other
items synced. A `work-journal-conflict` refusal names in `reason` an item whose receipt has no
local record. See
[share work through Git](../guides/standalone.md#share-work-through-git).

### work graph

```text
coordination-kit work graph [WORK] [--depth N]
```

Prints the decision graph over the configured apps' work files and the store, or the nodes within
`--depth` (default 2) of `WORK`.

### work why

```text
coordination-kit work why DECISION
```

Prints a decision's supersedes chain with each item's approved line, if any.

## Store

### store rebuild

```text
coordination-kit store rebuild
```

Verifies the event hash chain and recreates every projection from the events.

### store prune

```text
coordination-kit store prune [--account-path ABSOLUTE_PATH ...] [--retire-projections] [--target-bytes BYTES]
```

The one command that shrinks the store. It plans and applies a forward-only prune of closed
history in one pass, without a copy, and removes the Codex wake receipts a stored completion makes
redundant. See [prune closed message history](../guides/operations.md#prune-closed-message-history)
for the procedure.

- The prune reserves the live head before it plans, so no write lands between the plan and the
  fence. Until the fence, writers refuse with the transient `compaction-reserved` and a retry
  succeeds once the prune has selected its checkpoint.
- The storage check counts allocated blocks across the state directory, a legacy `var/` directory
  at the root and the journal. `--account-path` adds another bookkeeping location. Staging must
  fit below the 10 GB ceiling and on the journal's filesystem (`history-prune-storage-limit`).
- `--target-bytes` reports progress toward a one-time target for the same roots (for 1 GB,
  `1000000000`). It is informational.
- `--retire-projections` adds recognized role and coordinator projection files that match the
  verified replacement checkpoint. Files named by journal evidence and unknown or altered files
  stay in place.
- The output is `{schema: 1, kind, result, budget, target, wakeReceipts}`. `result` has the plan
  (`baseHead`, the selection, counts and the active-state proof), `removed` and `alreadyAbsent`.
  `budget` is the peak storage check, and is absent when the run finished an interrupted prune that
  had already staged. `target` appears with `--target-bytes`.
- `wakeReceipts: {receipts, locks, kept}` counts the Codex wake receipts and locks under
  `wake/codex/` that the prune removed, and the wakes whose files stay (no stored completion, an
  `ambiguous` outcome or bytes that do not match the journal proof).

An interrupted prune leaves an intent that the next `store prune` finishes. Once the old journal is
fenced, the next run must use the same options (`history-prune-custody-changed` otherwise). An
intent that never fenced is dropped, with its reservation, and the run plans again.
