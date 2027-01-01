# Commands

See [CLI principles](cli.md) for terms and conventions. Use `coordination-kit --help` for topics, examples and
the global options, `coordination-kit help work` for the commands of a topic and `coordination-kit help work list` for the
details of one command.
You can also put `--help` or `-h` anywhere before `--`, as in `coordination-kit work list --help`.

If a command or verb is missing or unknown, the usage error points to the relevant help.
An unknown verb also lists the topic's verbs. That list, and the help of a topic, leave out the commands that only harnesses
or the shell run.

## Find a task

| To                                    | See                                                                                                            |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Set up or upgrade a workspace         | [`init`](#init), [`check`](#check), [`session start`](#session-start)                                          |
| See what needs you                    | [`status`](#status), [`question list`](#question-list)                                                         |
| Get a change made and released        | [`work new`](#work-new), [`work take`](#work-take), [`work review`](#work-review), [`work close`](#work-close) |
| Ask another agent something           | [`msg send`](#msg-send), then [`msg show`](#msg-show) to see whether it was read                               |
| Give another harness a one-off job    | [One-off tasks](#one-off-tasks), or [for a work item](#one-off-sessions-for-work-items)                        |
| Switch a role to another harness      | [`session start --lead`](#session-start), then [`session stop`](#session-stop) for the old one                 |
| Find out why a session does not start | [Problems of sessions](#problems-of-sessions)                                                                  |
| Find out why a command was refused    | [Output and exit status](#output-and-exit-status), [`check`](#check)                                           |
| Share work with teammates             | [`work sync`](#work-sync), and [pull requests](work-files.md#pull-requests)                                    |
| Shorten a long list of old work files | [`summary start`](#summary-start), [`summary close`](#summary-close)                                           |
| Move a project or the workspace       | [`project add --move`](#projects-of-another-workspace), [`workspace move`](#workspace-move)                    |

## Usage

The `@andornaut/coordination-kit` package exposes the CLI as `dist/cli.js`. It uses Git, on Linux
`flock`, tmux or a Pi Roam server for the [sessions it runs](#run-sessions), and `gh` for [pull requests](work-files.md#pull-requests) and
[GitHub CI checks](#work-close).

| Command                                                                                                 | Does                                                               |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [`init`](#init)                                                                                         | Sets up a workspace, refreshes its files or upgrades it            |
| [`check`](#check)                                                                                       | Validates the configuration, the work files and what sessions need |
| [`workspace move`](#workspace-move)                                                                     | Moves the workspace to another folder                              |
| [`status`](#status)                                                                                     | Reports questions, messages, sessions, work and the runner         |
| `help`                                                                                                  | Prints the help of a command or topic                              |
| [`project add`](#project-add), [`remove`](#project-remove), [`rename`](#project-rename-and-role-rename) | Change the projects                                                |
| [`role add`](#role-add), [`remove`](#role-remove), [`rename`](#project-rename-and-role-rename)          | Change the roles of a project                                      |
| [`session start`](#session-start), [`stop`](#session-stop), [`restart`](#session-restart)               | Run sessions in tmux or on a Pi Roam server                        |
| [`session regroup`](#session-regroup), [`instruct`](#session-instruct)                                  | Correct the group in the app, and send startup instructions        |
| [`session join`](#session-join), [`remove`](#session-remove)                                            | Register a session at an address, or remove it                     |
| [`session list`](#session-list)                                                                         | Show the registered sessions                                       |
| [`session lead`](#session-lead)                                                                         | Changes which harness leads                                        |
| [`session observe`](#session-observe)                                                                   | Run by a hook                                                      |
| [`msg send`](#msg-send), [`list`](#msg-list), [`show`](#msg-show)                                       | Send and read messages                                             |
| [`msg close`](#msg-close), [`history`](#msg-history)                                                    | Close messages and list their events                               |
| [`question open`](#question-open), [`answer`](#question-answer)                                         | Record a question to the user, and its answer                      |
| [`question cancel`](#question-cancel), [`list`](#question-list)                                         | Cancel or list questions                                           |
| [`instructions list`](#instructions-list), [`show`](#instructions-show)                                 | Print the texts that tell an agent how to work                     |
| [`work list`](#work-list), [`show`](#work-show), [`history`](#work-history)                             | Read work items                                                    |
| [`work new`](#work-new), [`take`](#work-take), [`drop`](#work-drop)                                     | Create an item, and take or give it up                             |
| [`work block`](#work-block), [`unblock`](#work-unblock)                                                 | Record what an item waits for                                      |
| [`work review`](#work-review)                                                                           | Runs the review of an item                                         |
| [`work close`](#work-close)                                                                             | Closes an item once it is released                                 |
| [`work sync`](#work-sync)                                                                               | Shares work through Git                                            |
| [`summary start`](#summary-start), [`close`](#summary-close)                                            | Replace old work files with summaries                              |
| [`store verify`](#store-verify), [`prune`](#store-prune)                                                | Check and shorten the journal                                      |
| [`wake pause`](#wake-pause), [`resume`](#wake-resume)                                                   | Hold back and release wakes                                        |
| [`wake next`](#wake-next)                                                                               | Run by the wake service for a session                              |
| [`service show`](#service-show), [`unit`](#service-unit), [`run`](#service-run)                         | Check, install and run the wake service                            |
| [`completion bash`](#completion-bash), [`suggest`](#completion-suggest)                                 | Print the script for bash, and what it asks for on each Tab        |
| [`harness extension`](#harness-extension)                                                               | Prints the path of the Pi extension or Pi Roam plugin              |

### Global options

Every command accepts these options once each, anywhere before `--`. `--workspace` and `--format` take
their value as `--NAME VALUE` or `--NAME=VALUE`.

| Option                | Meaning                                                                        |
| --------------------- | ------------------------------------------------------------------------------ |
| `--workspace DIR`     | The [root](#root) of the workspace.                                            |
| `--format text\|json` | Text by default; JSON for programs. See [output](#output-and-exit-status).     |
| `-h`, `--help`        | The help of the command or topic the other words name.                         |
| `--version`           | The version; with `--format json`, `{schema, version, interface, distSha256}`. |

### Root

Every command reads one root: the directory holding `coordination-kit.json`, which is the folder of the workspace. The
first of these gives it:

1. `--workspace`;
2. a nonempty `COORDINATION_KIT_WORKSPACE`;
3. the current workspace: the nearest folder at or above the working directory that holds `coordination-kit.json`, or that is
   the Git checkout of a project of a [known workspace](configuration.md#one-workspace-per-project). In one folder its own configuration
   wins. So below a checkout that lies inside another workspace, the workspace of the checkout wins over the one around it.
   A checkout that several known workspaces have is `workspace-ambiguous`, which lists them as `workspaces`.

A named folder must be the root itself, or a folder of a linked worktree for the same folder of the primary checkout. The working
directory in a linked worktree also means the same folder of the repository's primary checkout, so a command run in an
item's worktree reads the primary checkout's configuration and store. [init](#init) uses the working directory itself, and
refuses in a linked worktree with `checkout-not-primary`. Where Git fails in a linked worktree, for example after the
primary checkout moved, the folder stands for itself when it holds `.coordination-kit/`; otherwise the command exits 1 with Git's
error. Project files come from each project's configured [path](configuration.md#projects-and-roles) under the root.

A workspace says which copy of the kit runs, so one above the working directory counts only when a command of the
user already succeeded there, or when it is the top of the Git checkout that holds the working
directory. Below any other one a command is refused with `workspace-required`, which names that folder, and `status`,
`session list` and `work list` report on no other workspace instead. Only a command that names a project, message or question of
another workspace, or whose calling session belongs to one, runs there. A folder, configuration or
`node_modules` of another user is `workspace-foreign`. Neither applies to a named folder.

Another workspace is used only in these cases, and except for `msg send` never when a folder was named:

- A command whose first argument is an address, a project or `PROJECT:WORK_ID`, such as `status PROJECT`: the workspace that
  has the project. When the current one has the project, it is used even if the role or item is missing there.
- `msg list`, `question open`, `session join`, `session remove`, `work take` and `work drop`, without a project: the one
  that the calling session belongs to. The operator belongs to none.
- `msg show` and `msg close`: the one that has the messages. `msg close` takes those of one workspace only, else it is
  `workspace-ambiguous`.
- `question answer` and `question cancel`: the one that has the question, `workspace-ambiguous` when several others have it.
- `msg send`: the one that has the project of `--to`; see [msg send](#msg-send).
- `status`, `session list` and `work list`, without a project: outside a workspace, every known one.

`init`, `instructions list`, `instructions show`, `harness extension`, and the `service` and `completion` commands need none.
All other commands take only the current one. So does a `WORK_ID` alone, which is an item of the project of the working
directory.

When some other workspace cannot be read, a question that the current one does not have is `workspace-unreadable`, with the
unreadable ones as `workspaces`, because they may have a question of the same ID. For a message this
happens only when no workspace that can be read has it.

A report on every workspace has the usual form for each, in text below the line `Workspace PATH`, in JSON as
`{"schema": 1, "workspaces": [REPORT, ...]}`. A workspace that gives no report, for example because its configuration cannot be
read, has the entry `{"schema", "error", "reason", "workspace"}`, and in text `Not read: REASON (CODE)`. The others still show, and
the command exits 1. A command that finds no workspace is `workspace-required`, whose
JSON lists the known ones as `workspaces`, and whose reason names those that cannot be read.

The kit remembers each workspace that a command of the user succeeded in, never a linked worktree, one file each in
`$XDG_STATE_HOME/coordination-kit/workspaces/`, by default below `~/.local/state`. Only these are searched. A workspace that no
longer exists is skipped, and so is an entry that cannot be read, is of another user or names a workspace of one, which `check` names with the warning
`workspace-record-unreadable`. Only one of them may have a [project ID](configuration.md#projects-and-roles). A duplicate is
`project-ambiguous`: `project rename` in one of them repairs it, and until then `--workspace` names the workspace for every
command but `msg send`.

When the root has Coordination Kit in its own `node_modules`, that copy runs the command, whichever copy was called. With
[`"kit": "path"`](configuration.md#the-kit-that-runs) it is the user's `coordination-kit` command instead. Outside a
workspace the copy that was called runs. The hand-over happens once: that copy uses the workspace that the first one found. An older
pinned copy that looks again and hands the command on is an error that says to upgrade its workspace. A
kit on `PATH` thus works at the version that each workspace pins, `--version` and help included. For `init` a newer copy
that was called runs itself, because it [upgrades](#upgrade) the root, and the [`service`](#service) commands,
[`completion`](#completion) and [`instructions show setup`](#instructions-show) always run the copy that was called.

### Identity

The caller is the calling session in the [registry](registry.md), and acts for its address. An environment variable
has the ID of its conversation:

| Harness | Variable                                                      |
| ------- | ------------------------------------------------------------- |
| Claude  | `CLAUDE_CODE_SESSION_ID`                                      |
| Codex   | `CODEX_THREAD_ID`                                             |
| Grok    | `COORDINATION_KIT_GROK_SESSION_ID`, or else `GROK_SESSION_ID` |
| Pi      | `COORDINATION_KIT_PI_SESSION_ID`, or else `PI_SESSION_ID`     |
| Pi Roam | `PI_ROAM_SESSION_ID`                                          |
| Vibe    | `COORDINATION_KIT_VIBE_SESSION_ID`                            |

A Claude subagent shares its parent's session ID, and so does one of Pi with the kit's extension. A Codex child thread acts as its nearest
spawn ancestor registered on Codex, as its rollout under `$CODEX_HOME/sessions` (default
`~/.codex/sessions`) records it. A Claude conversation that no session has, whose transcript proves
its `/clear` from a session's conversation, is that session: its first command records the new
conversation. A plain shell, with no such variable set, is the operator, recorded as the reserved
identity `coordination-kit/operator`. Only [`msg send`](#msg-send) has an option that names the caller, `--from ADDRESS`.

- Writes are attributed to the actual caller. A session caller must own what it changes
  (`owner-mismatch`, `recipient-mismatch`); the operator may act on any record.
- `session join` without `--conversation`, `msg list` and `question open`
  need a session and refuse a plain shell with `session-required`.
- A session that matches no registered session is `caller-unbound`, with the join command as `reason`.
  With two session variables
  set, the caller is `caller-ambiguous`, except in Vibe's shell.
  `msg send` accepts both, as a [session without a role](messages.md#sessions-without-a-role).
- Read-only commands need no identity.

The kit's extension gives `COORDINATION_KIT_PI_SESSION_ID`, the current conversation, to every program that a Pi session or
a subagent in its process starts. Without the extension Pi gives only the commands of its bash tool an ID, `PI_SESSION_ID`, which in a
subagent is the subagent's own. The kit's plugin gives `PI_ROAM_SESSION_ID` to every program that a Pi Roam session or a
subagent of it starts.

`session start` gives `COORDINATION_KIT_GROK_SESSION_ID` to Grok, whose subagents and later conversations in the same window
inherit it, so they act for the same role. The first command of a conversation that `/new` or `/fork` started in the window moves the session to
it. `GROK_SESSION_ID`, which Grok sets, serves a session that you opened and joined.

Vibe sets only `VIBE_SESSION=1` in its shell, which names no session, and passes on its own environment. There the
caller is the first of these that is set:

1. the Claude, Codex or Grok session that runs in that shell; with several, the caller is `caller-ambiguous`;
2. the Vibe session, by the ID that `session start` gave it, which it keeps after `/clear`;
3. the Pi Roam session, or else the Pi session, whose model Vibe runs.

Without any the caller is `caller-unbound`, and the `reason` says to start Vibe with `session start`.

A wake whose target is a Claude, Grok or Vibe session without a connection to the wake service is `refused` with
`manual-list-required` when the other guards clear. Pending messages stay open.

### Addresses

An address is `PROJECT` or `PROJECT/ROLE`. `PROJECT` means every role of the project, including roles added to its
configuration later; `PROJECT/ROLE` means that one role. The one role of a project without `roles` has no name and
the address `PROJECT`, so `PROJECT/ROLE` is refused for it. Where a value must name exactly one role, `PROJECT` of a project
with several means its [default role](configuration.md#projects-and-roles): in `msg send --to` and `--from`,
`session join` and `work block --owner`. Project IDs and role names are slugs; see
[projects and roles](configuration.md#projects-and-roles). A malformed address, including `PROJECT/*`, is a
usage error (exit 2), as is any other malformed value: an ID, a conversation ID, a harness name or
an option's choice. A well-formed address that names no configured role is a refusal (exit 3,
`address-unknown` where the command has no more specific code). The exceptions are `msg send --from`
and `msg history`, which take the address of a project the configuration does not declare as a
declared sender label.

Either form with `/task-N` is a [one-off task](#one-off-tasks), and with `/WORK_ID` the
[one-off session of a work item](#one-off-sessions-for-work-items). `PROJECT/task-N` and `PROJECT/WORK_ID` are those of the
default role. So no role can be named `task-` and digits or have the form of a work ID, such as `ck-0001`: letters and
digits, a dash and four or more digits (`name-reserved`, and `config-invalid` in the configuration).

A work item is `PROJECT:WORK_ID`, or `WORK_ID` alone for the project holding the working directory, else the
only project. Every work reference takes this form: the item of a `work` verb, `--work`
and `--parent`. A work file's `role` and `work new --role` are the name of a role of the item's project.
When the project has no work file for the ID and another project of the workspace does, the reason of `work-file-missing`
names the one to give. That of `work-not-open`, as of `msg send`, does so only when that item is open.

### Selection

The commands that [run sessions](#run-sessions) take `[ADDRESS...] [--harness HARNESS]`:

- `ADDRESS` selects the sessions at an address, and `PROJECT` those of every role of the project.
- `--harness HARNESS` keeps only the sessions of `claude`, `codex`, `grok`, `vibe`, `pi` or `pi-roam`. An address has at
  most one session per harness, so `ADDRESS --harness HARNESS` is one session.
- `--all` is every session and excludes the others. `session stop`, `restart`, `regroup` and `instruct` need
  it or another selection.

### Durations

An option that takes a length of time takes a whole number with a unit, `ms`, `s`, `m` or `h`,
such as `30s`, `15m` or `2h`, or `0`. Any other value is a usage error.

### Text limits

New text has a limit by its kind. An emoji of one code point counts as one character. A longer text that the store already has still reads as before.

| Kind   | Limit            | Texts                                                                                                            |
| ------ | ---------------- | ---------------------------------------------------------------------------------------------------------------- |
| Label  | 200 characters   | The title and approval of a work item, an option of a question, the Git author's name and email                  |
| Reason | 1,000 characters | The reason of `work block`, `question cancel` and `work close --unreviewed`                                      |
| Text   | 4,000 characters | The scope of a work item, a question, its answer, each field of a review finding                                 |
| Body   | 1 MiB of UTF-8   | The body of a message, and a one-off task with the lines that the kit adds                                       |
| ID     | 64 characters    | A project, role or question ID that you give. A question ID that the kit makes from a long address can be longer |

Each is one line, except a question, a body, a scope from `--scope-file` and a review finding.

### Text from a file

`--body-file`, `--task-file`, `--scope-file` and `--text-file` read the text of `--body`, `--task`, `--scope` and `--text` from a
file, or from standard input with `-`. Give one of the two. The path is relative to the working directory, and the file must be UTF-8
(`text-encoding-invalid`). A scope, question or answer loses the last line feed of the file, and is refused with a
carriage return in it (`scope-invalid`, `text-invalid`), so save the file with LF line ends.

### Output and exit status

Commands print short plain text: what happened, the item, address or message it concerns, and a `Next:`
line when a command follows. Text about a whole workspace names it in the first line, by [its name](configuration.md#the-name-of-the-workspace), as in
`4 roles in WORKSPACE` or `No pending questions in WORKSPACE`; below a line `Workspace PATH` it does not name it again. Text about a
part names the part: a role by its address, a work item as `PROJECT:WORK_ID`, and a message or question with the address that it is
for. A refusal and a failure start with the workspace that was searched, unless the message has its path. When none has what the
command names, they start with `every known workspace`, or for a message or question with `no known workspace has it`. Titles, reasons and other recorded text print on one line, or as an
indented block for a body, with control characters escaped. The wording may change in any release.

With `--format json` a command prints one JSON object, whose first keys are `schema` and `workspace`, the folder of the
[workspace](#root) that it reports on, an absolute path with links resolved. The commands that need no workspace leave
`workspace` out; the shapes below do not repeat it. A refusal has neither key. The other fields in
this reference are those of the JSON. The commands whose output a program reads have one format and
ignore `--format`: [wake next](#wake-next), [service unit](#service-unit), [completion](#completion) and
[harness extension](#harness-extension).

A report's `problems` and `warnings` are lists of `{code, message, path?, line?, subject?}`: `subject` is what
the problem concerns, such as a project, address or session, `path` is relative to the directory of a project
that is the subject, and `line` is 1-based. A
problem fails the result and a warning does not. In text each is one line,
`error: SUBJECT: MESSAGE (CODE)` or `warning: SUBJECT: MESSAGE (CODE)`, where `SUBJECT` is the most
specific thing to fix: a file as `PROJECT:PATH` or `PROJECT:PATH:LINE`, else the session, address or project. The
text of [check](#check) ends with one count line, such as `2 problems, 1 warning in 12 work files` or
`No problems in 12 work files`.

Stdout carries the answer to what was asked and stderr says why a command did not do it; nothing
prints on both. With `--format json` the causes that a report names are in its JSON alone. Every command
follows one exit status rule:

| Exit | Meaning                                                                                      | Stderr                                                                                    |
| ---- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 0    | Success.                                                                                     | Nothing, or warnings.                                                                     |
| 1    | The command ran and reports problems.                                                        | Nothing, or for a command that acts the problems as text.                                 |
| 1    | Unexpected or transient: an I/O, lock, Git or validation failure, or a transient code below. | `coordination-kit: WORKSPACE: MESSAGE`, or `coordination-kit: WORKSPACE: CODE[: REASON]`. |
| 2    | A usage error: bad arguments, a malformed value, an unknown option.                          | `coordination-kit: MESSAGE` and `Hint: run coordination-kit COMMAND --help`.              |
| 3    | A refusal: the command will not do this as asked.                                            | `coordination-kit: WORKSPACE: REASON (CODE)`, or `coordination-kit: WORKSPACE: CODE`.     |

With `--format json` a refusal is one JSON line, `{"error": CODE}`, the last on stderr; it adds
`reason`, the text's message without the workspace, when there is one, as in
`{"error":"owner-unresolved","reason":"the role in the work file is not a role of the item's project"}`. The reason names what was refused or says what the
caller can do. `project remove`
adds `project` and `blockers`, and `msg close` of several messages adds the `id` of the one that failed, unless `reason` is that ID.
Usage errors and exit 1 failures are text in both formats. A usage error names the option or
argument, never a value: `unknown option --x`, `WORK is required`.

Commands whose normal result can be negative print their report and exit 1. [check](#check) and
[summary close](#summary-close) name their problems on stdout. [work close](#work-close) with CI runs that have
not passed, [work sync](#work-sync) with conflicting or invalid items and each
[work transition](#sync-after-a-transition) whose sync needs handling name theirs as text on stderr. [status](#status) exits 1 when it could not read a source, which its report names. [work list](#work-list)
prints its report, then fails when a source could not be read. The commands that
[run sessions](#run-sessions) print what they did on stdout, their problems and warnings as text on stderr,
and exit 1 with problems. Retry only a transient exit 1.

An output that cannot be written, as on a full disk, ends with one line on stderr and exit 1. A reader that closes
the pipe early, as `head` does, is no failure.

These codes are transient and exit 1 rather than 3:

| Code                                            | Cause                                                                       |
| ----------------------------------------------- | --------------------------------------------------------------------------- |
| `journal-busy`                                  | The store is locked by another writer.                                      |
| `work-sync-busy`, `work-local-changed`          | Another sync of the workspace runs, or work changed during a sync or close. |
| `registry-unavailable`, `registry-conflict`     | The registry cannot be read, or changed during the command.                 |
| `project-git-failed`                            | Git could not read a project's checkout; `reason` names the failure.        |
| `config-conflict`                               | `coordination-kit.json` changed during a command that changes it.           |
| `forge-cli-unavailable`, `forge-request-failed` | The forge CLI is missing or its request failed.                             |
| `work-remote-unreachable`                       | `work sync` could not reach the remote.                                     |
| `work-push-unconfirmed`                         | The journal branch kept moving while `work sync` pushed.                    |
| `status-incomplete`                             | A source of `work list` was unavailable; the report is partial.             |

Every other refusal code exits 3. Besides each command's own codes, any command may refuse with
`config-missing` (the root has no `coordination-kit.json`; `reason` names that fixed filename and the action),
`config-invalid` (it does not parse or validate), `registry-invalid`, `registry-role-unconfigured`, `project-unavailable`
(a project's directory is missing or outside its checkout), `address-unknown` or `project-unknown`.
The `reason` of an address, project or session that does not exist says so and what to give instead, as in
`coordination-kit: every known workspace: there is no project nope; session list prints the addresses (address-unknown)`. A refusal for a
caller that may not act is `caller-unauthorized`, whose `reason` says to run as the operator or a
session of the project. The `reason` of `config-invalid` and
`registry-invalid` lists each problem, such as `/projects/sample/path: is required`, separated by
semicolons.

Options parse strictly. An unknown option, a missing or blank value, an extra positional argument
or a single-value option given twice is a usage error. Only options shown as `[--option VALUE]...` repeat.

In the JSON of `--version`, `{"schema":1,"version":V,"interface":N,"distSha256":H}`, `N` is the
[interface](#interface) and `H` the sha256 of the running `dist/cli.js`, or 0 and 64 zeros from
source.

### Interface

Delivery Kit reads the following, and nothing else of Coordination Kit. An incompatible change to it raises
the number `interface` of `--version --format json`, which is `coordinationKitInterface` of the package's
`package.json` and is now `6`. Delivery Kit accepts a Coordination Kit by this number, not by its version.

- The CLI is `node_modules/@andornaut/coordination-kit/dist/cli.js` in the root, run with `node`, with
  `--workspace DIR` before the command. `COORDINATION_KIT_WORKSPACE` names the root too.
- `--version --format json` exits 0 and prints `version` and `interface`.
- [`session list --format json`](#session-list) prints `workspace`, an absolute path, and of each of `projects` the
  `project`, its ID, and `path`, an absolute path or null.
  `session list PROJECT` prints the workspace that has the project, by the [rules of every command](#root), with that
  project only. Outside a workspace, as in `/`, `session list` runs the copy that was
  called, never the one of any folder, records no use, and prints `workspaces`, a list with a report for each known workspace or
  `{"schema", "error", "reason", "workspace"}` for one without. Of each report Delivery Kit reads `workspace`,
  `projects[].project`, `projects[].path` and `roles[].address`. The refusal `workspace-required` has
  `workspaces`, a list of folders.
- `session list` also prints `earlierRoots`, new after 0.50.0: the folders that the workspace moved away from.
  `delivery-kit workspace move` takes state only from one of them.
- [`msg send --from SENDER --to ADDRESS --key KEY --body-file FILE --format json [--fyi]`](#msg-send) prints
  `duplicate`. The same key from the same sender is stored once; a key may hold letters, digits, `.`, `_`,
  `:` and `-` ([message keys](messages.md#message-keys)). `SENDER` may be a name such as `delivery-kit` that
  is no project of the workspace. An `ADDRESS` that is a `PROJECT` alone reaches its default role.
- [Exit status](#output-and-exit-status): 0 is done, for `msg send` stored. 2, a usage error, and 3, a refusal,
  are permanent. Any other may be retried, with the same key.
- With exit 3 and `--format json`, the last line of stderr is JSON with `error`, a code of lower-case letters,
  digits and hyphens, at most 64, that starts with a letter or digit, and with `reason` when there is one. The
  codes themselves may change.
- [Work files](work-files.md) are `docs/work/ID.md` in the project, where `ID` is `[a-z][a-z0-9]*-` and at
  least four digits. Their front matter, between `---` lines, has the line `status: VALUE`, and `done` is the
  value of finished work.
- The variables that identify a session, which Delivery Kit removes from the processes it starts, are
  `CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `COORDINATION_KIT_PI_SESSION_ID`, `COORDINATION_KIT_VIBE_SESSION_ID`, `PI_ROAM_SESSION_ID`,
  `PI_SESSION_FILE`, `PI_SESSION_ID` and `VIBE_SESSION`.

New fields, commands, options and refusal codes do not change the number.

## Setup

### init

```text
coordination-kit init [--project ID] [--name NAME] [--short SHORT] [--role ROLE]...
```

Makes the repository a workspace with itself as the first project, or refreshes and upgrades an existing
workspace. Run it at the top of the primary checkout. It commits nothing, starts no session and may run
while sessions do. Running it again with the same settings changes
nothing.

In a repository without `coordination-kit.json` it creates:

- `coordination-kit.json` with one project at `.`. Its ID is `--project`, else the directory's name in lower case
  with other characters as `-`. An ID over eight characters gets a `short`, unless `--short` gives one.
  `--name` sets its [display name](configuration.md#projects-and-roles). `--role`, given at least twice, names
  its roles, the first as the default one;
- `docs/work/.gitkeep` when that folder is empty or missing, and `docs/roles/ROLE.md` for each named role, for you to
  [fill in](configuration.md#instructions);
- a line in `.git/info/exclude` for `/.worktrees/`, when Git does not ignore it already.

In an existing workspace it leaves the settings alone and refreshes what it manages: the
exclude lines of the root and of each project's checkout. In a workspace of
several projects the options above are `init-options-unsupported`.

The text has one line per file, `Created`, `Updated` or `Kept`, then the files to commit and the next
commands, and last what you can tell [an agent that you opened yourself](../guides/getting-started.md#join-a-session-that-you-started).
The JSON is,
for a workspace of one project and for one of several:

```text
{schema, project, roles, defaultRole, configFile, registryFile, revision, duplicate, kit, commit, join,
 scaffold: {workDirectory, createWorkDirectory, roleInstructions: [{address, path, action}],
            localExclude, next}}
{schema, projects, configFile, registryFile, revision, duplicate: true, kit, commit, join,
 checkouts: [{folder, projects, localExclude}], unavailable: [{project, reason}]}
```

`kit` is `{files, from, to}` after an install, else null. `commit` lists the tracked files that `init` wrote. `join` is
the command with which such an agent joins. An `action` is `create`, `update` or `preserve`. `unavailable` names each project whose checkout cannot be read, where nothing is written.

| Refusal                   | Meaning                                                                                                               |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `checkout-not-primary`    | The folder is a linked worktree or not the top of a checkout.                                                         |
| `state-not-ignored`       | Git does not ignore a folder that the kit needs. The reason has the lines for `.gitignore`, which `init` never edits. |
| `state-dir-tracked`       | Git tracks files of `.coordination-kit/`.                                                                             |
| `project-root-conflict`   | The repository is a project of another workspace. Run [`project remove`](#project-remove) there first.                |
| `name-taken`              | Another workspace has a project with the ID. Give another with `--project`.                                           |
| `init-config-conflict`    | The options differ from the configuration, or it changed during the command.                                          |
| `registry-without-config` | The state folder has a registry, but `coordination-kit.json` is gone.                                                 |
| `path-conflict`           | A file or folder that the kit needs exists as something else.                                                         |

#### Upgrade

When the root's `package.json` names Coordination Kit, `init` of a newer release installs that release there
with npm and pins it. It changes no setting and no other package. Call the new release from its archive or a
newer copy on `PATH`, because the installed copy is the old one; see
[upgrade](../guides/operations.md#upgrade). It creates no `package.json`: without the entry nothing is
installed. A failed install restores `package.json` and the lock file. A workspace with
[`"kit": "path"`](configuration.md#the-kit-that-runs) is upgraded with `npm install --global`, and `init` installs nothing.

`init` is refused with `kit-unsupported` when the release does not accept the installed Delivery Kit, or the one that its
install brings: install both together, as the refusal says. An upgrade is refused with `runner-running` while the [managed delivery runner](../guides/delivery.md) runs,
with `runner-unknown` when that cannot be told, and with `kit-newer` when `package.json` names a newer release
than the one that runs.

### check

```text
coordination-kit check [PROJECT...]
```

Read-only validation of every configured project, or of the projects named. Without `PROJECT` it also checks what
[sessions need](#problems-of-sessions) to launch, with the plugin of a Pi Roam server that runs, and when
[delivery is configured](../guides/delivery.md) runs Delivery Kit's check and lists its findings. For each project it checks work-file
front matter in the working tree. Run from a linked worktree of a project's checkout, it reads that
worktree's work files for each project in the checkout; every other project, and every project from anywhere
else, is read from its primary checkout. Configuration, role instructions and remotes are always the
root's and the primary checkout's. Prints `Check of WORKSPACE`, or of the projects named, one [line](#output-and-exit-status) per problem and
warning, then the count line. The JSON is

```text
{schema, ok,
 projects:     [{project, path, checkout, workItems}],
 problems: [{code, message, path?, line?, subject?}],
 warnings: [{code, message, path?, subject?}]}
```

and exits 1 when there is any problem, 2 on a usage error. `checkout` is the absolute path of the
checkout the project's files were read from, null when the checkout cannot be read. The
`subject` of a project's problem is its ID, and its `path` is relative to that project. The work-file rules and their
codes are in [work files](work-files.md#check). A project checkout that cannot be read is
`project-unavailable`. `warnings` names each [size limit of the summaries](work-files.md#summaries) that
is close, each checkout without a Git remote as `remote-missing`, and without `PROJECT` a workspace without a
[coordinator](configuration.md#coordinator) as `coordinator-missing` and a pin that
[`"kit": "path"`](configuration.md#the-kit-that-runs) leaves unused as `kit-unused`; a warning does not change `ok`
or the exit status.

A checkout that [another known workspace](configuration.md#one-workspace-per-project) has too, or a project with its own
`coordination-kit.json`, is `project-root-conflict`. A project ID that [another workspace](configuration.md#projects-and-roles) has too is `name-taken`, naming that
workspace. Each role the project declares in
`roles` needs its own [instructions](configuration.md#instructions): when its file or the root
directory is missing, an `instructions-missing` problem; when its file is also a project's
instructions, an `instructions-name-conflict` problem. Their `subject` and `path` locate the project
and file, while each message gives the cause and action without repeating supplied names. A project without declared roles needs no role instructions, and project instructions are
never a problem. A project checkout with several Git remotes is a `remote-ambiguous` problem, naming the remotes but never their URLs, and one whose remote has no
HEAD ref is `branch-unresolved`; see
[remote and default branch](configuration.md#remote-and-default-branch). Each message says how to
fix it. See [work files](work-files.md) and
[project documentation](../guides/project-documentation.md).

### workspace move

```text
coordination-kit workspace move PATH
```

Moves the workspace to PATH: `coordination-kit.json`, the whole [state](configuration.md#state) with the older history, and
the kits that `package.json` names. PATH is the checkout of a project of the workspace, an empty folder, which may have a
repository and a `.gitignore`, or one that the command creates. An empty or new one gets `git init` and becomes no
project. Stop every session first with `session stop --all`, and run it from a plain shell. A session with a pending question stops only with `--now`; the question goes along.

- The old folder stays where it is. When it was a project, it is one like the others now. By default it was the
  coordinator, so the move writes it to `coordinator`: `project remove` refuses it until the key names another project.
- Paths in the configuration are rewritten. The instructions in a folder of the old root are copied to the same
  place below PATH, and `instructionsRoot` names that place. Those in the own checkout of a project that sets
  `instructionsRoot` stay there. The originals stay too, and nothing reads them.
- `package.json` at PATH gets the entries for Coordination Kit and Delivery Kit of the old one, and npm installs them. The relative
  path of a local archive (`file:`) is adapted. With
  [`"kit": "path"`](configuration.md#the-kit-that-runs) that happens only when the old one names Delivery Kit.
  The old `package.json` stays as it is.
- Everything in the old state folder moves, files that the kit does not know included, except the
  `retired-*` folders. Locks are made again. The next `session start` writes the launch files again with the new paths.
- The old state goes to `OLD/.coordination-kit/retired-TIME/` with the old configuration. `--workspace` with that folder and
  `msg history` reads it. Delete it when you no longer want it.
- When `package.json` names Delivery Kit, its own `workspace move` takes `.delivery-kit/` along. It is asked before the first
  change, and what it refuses then refuses the move with its code. When it fails later, the move stays unfinished with
  `move-pending`: settle the reason and repeat the command. When none is installed, `.delivery-kit/` stays
  in the old folder, and the result says what to do; see
  [move the workspace](../guides/operations.md#move-the-workspace-to-another-folder). Other tools' folders stay.
- When the workspace has a Pi Roam session, its Pi Roam project gets the new name and folder, and keeps its sessions and
  model. The server is not started for it. When that fails, the workspace still moves, and the warning
  `pi-roam-project-not-changed` says what to change on the server's page.

It commits nothing, and prints what to commit and which lines `.gitignore` at PATH lacks. Until they are there, the
`.git/info/exclude` of that clone has them.

The old workspace works unchanged until PATH has a verified copy of the state. A move that stopped part way finishes
when repeated from the old root. From that copy on until the move ends, the old store
refuses each write with `move-pending`.

A repeat needs stopped sessions too, so `session start` and `session restart` at PATH are refused with `move-pending`
until the move ends. It touches the old state only when PATH still has the whole store and the registry,
else it is refused with `move-blocked`: copy `coordination/` and `registry.json` there again from the old state folder.

The JSON is `{schema, from,
workspace, config, coordinator, project, kit, copied, unavailable, removedConfig, retired, ignore, delivery, deliveryState, warnings, commit, next,
resumed}`, where `project` is the one at the old folder and `kit` the version that npm installed, each or null. `delivery`
says whether the workspace manages the delivery runner. `deliveryState` is `moved` or `stayed`, or null without state of
Delivery Kit, and `warnings` has its warnings and that of Pi Roam, `[{code, message, path?, subject?}]`.

| Refusal                            | Meaning                                                                                                                     |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `session-running`                  | A session of the workspace runs, or that cannot be told.                                                                    |
| `runner-running`, `runner-unknown` | The [managed delivery runner](../guides/delivery.md) runs, or that cannot be told.                                          |
| `move-blocked`                     | PATH has files and is no project, is inside another repository, or is the checkout of the kit, which needs `"kit": "path"`. |
| `project-root-conflict`            | PATH is a workspace, a project of another one, or where another one is moving.                                              |
| `checkout-not-primary`             | PATH is a linked worktree.                                                                                                  |
| `state-not-ignored`                | PATH is a project whose `.gitignore` lacks a line, which the reason has.                                                    |
| `path-conflict`                    | The state folder at PATH has an entry that the workspace brings, or instructions cannot be copied there.                    |
| `kit-missing`                      | `package.json` names Delivery Kit without Coordination Kit, which it needs.                                                 |
| `instructions-conflict`            | Another instructions file is where one would be copied.                                                                     |
| `move-pending`                     | This move, or a [move of projects](#projects-of-another-workspace), is unfinished; the reason has its command.              |

## Projects and roles

### project add

```text
coordination-kit project add PATH... [--project ID] [--name NAME] [--short SHORT] [--role ROLE]...
coordination-kit project add PATH... --move
coordination-kit project add --from PATH
```

Adds the repository at each PATH, the top of a primary Git checkout, to the workspace. The options are those of
[`init`](#init) and take a single PATH. It adds the project to `coordination-kit.json` and creates in its checkout
what `init` creates in the root's.
The operator and any registered session of the workspace may run it, also a [one-off session](#one-off-tasks). Any other session is
`caller-unbound`. It works while sessions run, and commits nothing.

A project that the workspace has already stays as it is, and options that differ from its settings are
`init-config-conflict`. The JSON is
`{schema, projects: [{project, path, duplicate}], config, duplicate, files, commit, moved, next, join}`:

- `files` lists what it did with each file, and `commit` the files to commit.
- `next` lists the commands to run. With the second project they include a plain `session start`, which moves the windows
  to the [new tmux sessions](configuration.md#launch).
- `join` is the command that an agent you opened yourself runs to join.
- `moved` is null without `--move` or `--from`.

Refusals (exit 3):

- `project-root-conflict`: the project is in another workspace. Add `--move` to bring it over.
- `project-id-unavailable`: another project has the ID, or the directory's name gives none. Add the project alone, with
  `--project`.
- `name-taken`: another workspace has a project with the ID. Add the project alone, with `--project`.
- `checkout-not-primary`: a PATH is not the top of a primary checkout.

#### Projects of another workspace

`--move` brings the projects at each PATH over from their workspace, and `--from PATH`, without `--move` or another
PATH, every project of the workspace there. Only the operator or a session of the
[coordinator](configuration.md#coordinator) of the receiving workspace may do this (`caller-unauthorized`). Stop the sessions of the projects first.
A moved project keeps its ID, names and roles, so `--project`, `--name`, `--short` and `--role` are usage errors. A PATH that is
in no workspace is added as without `--move`, and PATHs of several other workspaces are a usage error.

Moved are the project's entry in the configuration, its sessions, pending questions, open messages and started
work, with their IDs and times. Its older history and the `launch` settings stay in the old
workspace. Instructions files outside the project's checkout are copied. When every project moved, the old
configuration goes to `OLD/.coordination-kit/moved/`, and `--workspace OLD/.coordination-kit/moved msg history`
reads the old history.

Afterwards commit both configurations, and run `session start` for the projects. A move that stopped part way
finishes when repeated. `moved` in the JSON is `{schema, from, workspace, projects, sessions, messages, questions, work,
copied, unavailable, history, config, removedConfig, next, resumed}`.

| Refusal                 | Meaning                                                                                                                                |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `session-running`       | A session of the projects runs, or that cannot be told.                                                                                |
| `task-open`             | A project has a [one-off session](#one-off-tasks). The reason has the commands that end it.                                            |
| `move-blocked`          | A project cannot leave alone, as when it shares a checkout with one that stays, or `coordinator` or `launch.delivery.notify` names it. |
| `move-pending`          | An earlier move is unfinished; the reason has its command. Renames and `project remove` refuse with it too.                            |
| `move-same-workspace`   | The projects are in this workspace already.                                                                                            |
| `name-taken`            | A project here has the ID or short name, or a third workspace has the ID.                                                              |
| `session-name-taken`    | A session here has the [key](#sessions) of one.                                                                                        |
| `item-taken`            | This store has a message, question or work item with the ID.                                                                           |
| `instructions-conflict` | Another instructions file is where one would be copied.                                                                                |

### project remove

```text
coordination-kit project remove PROJECT
```

Removes a project from the workspace, for a project that has ended or goes on alone. To bring it to another
workspace with its open state, use [`project add --move`](#projects-of-another-workspace) there.
It removes:

- The state directory: the wake files, connection files and wake locks of the project's sessions.
- The registry: the project's sessions.
- `coordination-kit.json`: the project's entry, and its addresses in `launch.delivery.notify`.

It removes them in that order, so a run that stops in between leaves a valid root, and running it
again finishes the removal. The project's history stays in the journal and reads as before;
[work list](#work-list) lists only its started, unfinished records while it is not configured,
and a send to it is refused with `recipient-unknown`, as for any address the configuration
does not name. Work files,
instructions files and the project's checkout are unchanged. The project may be configured again, in this
root or another: its history then reads again. A project removed from the configuration by hand while
the registry keeps its sessions has those sessions removed.

- Only the operator or a session of the [coordinator](configuration.md#coordinator) may do this; another session is refused with
  `caller-unauthorized`. `PROJECT/ROLE` is a usage error.
- Refusals (exit 3): `project-unknown`, `PROJECT` is not configured and the registry has no session of
  it; `coordinator-protected`, `PROJECT` is the coordinator: set
  `coordinator` to another project first.
- `remove-blocked` (exit 3) names everything that keeps the project. `reason` says why and lists
  each blocker as `KIND ID`. The text adds a line `KIND ID: SETTLE` for each, and the JSON adds `project` and `blockers`, each `{id, kind, settle}`
  where `settle` says how to clear it:

  | Kind              | ID                | Blocks while                                                                                                                         |
  | ----------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
  | `session`         | ADDRESS (HARNESS) | A session of the project is known to run.                                                                                            |
  | `session-unknown` | ADDRESS (HARNESS) | The running-state probe is unavailable, so whether the session runs is not known.                                                    |
  | `work`            | `PROJECT:WORK_ID` | A work item of the project, or owned by one of its roles, is started and unfinished, and no summary on the default branch covers it. |

  `work close` reads the item's work file through its configured project, so started work is settled
  before the removal. For a project that is not configured, `settle` says to add it to
  `coordination-kit.json` again first.

  ```json
  {
    "error": "remove-blocked",
    "reason": "it has a session that runs or may run, or started work: session game/tech (claude); work game:g-0001",
    "project": "game",
    "blockers": [
      {
        "id": "game/tech (claude)",
        "kind": "session",
        "settle": "session stop game/tech --harness claude"
      },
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

The JSON is `{schema, project, roles, config, registry: {revision} | null, removed, open, next}`, where `next` is a plain `session start` when one
project is left, which moves the windows to the tmux sessions [without a suffix](configuration.md#launch), and `removed`
lists the files removed and `open` what the project leaves open in the store, each `{id, kind,
settle}`, for the operator to settle afterwards:

| Kind       | ID          | Open while                                                      | `settle`                                    |
| ---------- | ----------- | --------------------------------------------------------------- | ------------------------------------------- |
| `question` | question ID | A role of the project has a pending question.                   | `question answer ID, or question cancel ID` |
| `message`  | message ID  | A message to a role of the project is not closed, taken or not. | `msg close ID`                              |

### role add

```text
coordination-kit role add PROJECT/NEW
```

Adds a role to a configured project, also one in use: its sessions keep running and keep their names.

- A project with several roles gets `NEW` appended to its `roles`.
- The unnamed role of a project without `roles` takes the name it had before [`role remove`](#role-remove) left it alone,
  else `main`. With `main`, `roles` becomes `["main", NEW]` with `defaultRole` `main`, and the registry and the store's history follow as in a
  [role rename](#project-rename-and-role-rename). Its work files have no `role`, so they belong to that role.
  Its name as `NEW` is `role-exists`.
- A removed role may be added again: its history then reads again. A name that a rename took elsewhere is `name-taken`,
  as is `PROJECT/main` for the unnamed role while another role's history is there.
- A role the project already has is `role-exists`, and a project the configuration does not name
  `project-unknown`. The operator or a session of the project may add; another session is refused with
  `caller-unauthorized`, whose `reason` starts `role add is not authorized`. `PROJECT` without a role name is a usage
  error.

It creates the [instructions file](configuration.md#instructions) of the new role, and of the one that got a name, for you to
fill in. The output names the files to commit and the command that
starts a session. A command that stopped
part way finishes when repeated, with `resumed: true`, while a session or a store record is still
under `PROJECT`; without one the repeat is `role-exists` and writes nothing. The JSON is
`{schema, address, renamed: {from, to} | null, config, files, commit, next, registry: {revision} | null, resumed}`.

### role remove

```text
coordination-kit role remove PROJECT/ROLE
```

Removes a role from a project with several: its sessions with their wake files, connection files and wake locks from the
state directory and the registry, and the role from `coordination-kit.json`, with its address in
`launch.delivery.notify`. The caller, the blockers of
`remove-blocked` and `open` are those of [`project remove`](#project-remove), for this role only; the refusal names the
role in `address`. Its history stays readable. Its work files lose their `role`, so they belong to the default role. Its
[instructions file](configuration.md#instructions) stays, and the output names it.

When one role remains, it becomes the only role of the project, addressed as `PROJECT`: the reverse of
[`role add`](#role-add). The configuration loses `roles` and `defaultRole`, the address of the role in
`launch.delivery.notify` becomes `PROJECT`, the registry and the store's history follow
as in a [role rename](#project-rename-and-role-rename), and its work files lose their `role`. Its sessions keep their
names and may run. It reads only the project's instructions, so its own instructions file is named too.

- The default role is `default-role` while several others remain: set another `defaultRole` first.
- The only role is `only-role`: use `project remove`.
- A project with a [one-off session](#one-off-tasks) is `task-open`. The reason has the commands that end it.
- A later `role add` gives the remaining role its former name again, so the histories of the two roles never mix. The
  removed role may be added again too.

A command that stopped part way finishes when repeated, with `resumed: true` when the configuration was written. The JSON is
`{schema, address, renamed: {from, to} | null, config, registry: {revision} | null, removed, open, instructions,
workFiles, commit, resumed}`, where `instructions` lists the instructions files that no role reads any more.

### project rename and role rename

```text
coordination-kit project rename PROJECT NEW
coordination-kit role rename PROJECT/OLD PROJECT/NEW
```

Renames a project, or one role of a project, everywhere in one step:

- `coordination-kit.json`: the project key and `coordinator`, or the role in `roles` and `defaultRole`, and for both
  the addresses in `launch.delivery.notify`. A `short` that the kit made from the former ID is made anew, and one that you
  chose stays.
- For the project at the root, the [name of the workspace](configuration.md#the-name-of-the-workspace): its Pi Roam project
  is renamed, or the warning `pi-roam-project-not-changed` says what to change on the server's page. With several projects
  `next` is a plain `session start`, which moves the windows to the new tmux sessions.
- The registry: each session's address, and the [key](#sessions) of each session whose role's base changes. The
  wake files, connection files and wake locks of those sessions are removed, and their outstanding wakes settled,
  so the next message wakes each under its new key. Their titles change at the next `session start`.
- The store: a `name.renamed` event in the journal with the renamed sessions. Events keep the names
  they recorded and read under the new ones: messages, questions, sessions, work records, their
  owners and assignees, and `OLD:WORK_ID` references in links.
- For a role, each work file in the project's working tree whose `role` names the former one.
- The [instructions file](configuration.md#instructions) of the project or role, `OLD.md`, becomes `NEW.md`. It is
  copied instead when another project or role has it too.

Other kits' state folders keep their paths. Commit the files that the output names
afterwards. Until then, a committed work file's `role` that has the former name
resolves to the new one through the store's renames. The former name addresses nothing and is
never configured again.

- The operator or a session of the renamed project may rename; another session is refused with
  `caller-unauthorized`.
- `project rename` with `PROJECT/ROLE`, `role rename` without, two roles of different projects and `OLD` equal
  to `NEW` are usage errors.
- Refusals (exit 3), before anything is written: `name-reserved`, either name is
  a [reserved address](configuration.md#projects-and-roles); `project-unknown` or `address-unknown`, `OLD` is not
  configured, or was renamed to another name; `name-taken` with `NEW` as `reason`, `NEW`
  is configured, is a former name or owned work records, questions, received messages or sessions
  in the store, as a [removed](#project-remove) project did; `name-taken` with the folder, a project of another
  workspace has the ID `NEW`; `session-name-taken` with the
  key as `reason`, a session at another address has the new [key](#sessions) of one; `session-running` with the
  sessions as `reason`, a session to rename is known to run or its state is unknown; `task-open`, the project has a
  [one-off session](#one-off-tasks); `instructions-conflict`, both `OLD.md` and `NEW.md` exist.
- `config-conflict` and `registry-conflict` (exit 1): the configuration or registry changed
  during the command; run it again.

The configuration is written first and the journal last. When the command stops in between, run
it again: with `NEW` configured and `OLD` not, it finishes the registry, the work files, the
instructions and the journal record and reports `resumed: true`. The JSON is `{schema, kind, from, to, roles: [{from, to}],
short: {from, to} | null, sessions: [{from, to}], config, registry: {revision} | null, workFiles: [PATH],
instructions: {action: move | copy, from, to} | null, commit, next, warnings, resumed}`.

## Status

### status

```text
coordination-kit status [ADDRESS...]
```

Read-only report of every project, or of the projects and roles named: pending questions, unread messages (without
those [for information only](messages.md#messages-for-information-only)), sessions, the delivery runner, work,
and what to do next. It queries GitHub only for required pull requests. A launch source that doesn't
answer within five seconds counts as unreadable.

The last line of the text names [`instructions show status`](#instructions-show), which tells an agent how to report the
status to the user. The JSON of the report is schema 11:

```text
addresses         the addresses given
complete          false when a source could not be read
store             {status: available | absent | unavailable, reason?}
pendingQuestions  [{id, address, session, text, work, options, state, openedAt, ...}], or null
unread            [{id, from, fromRoot, to, session, wake}], or null
wakes             {paused}
changing          whether a command that changes sessions is at work
runner            {running, reason?, version, idle, notify, identityStatus}, or null when delivery is not configured
sessions          [{name, address, lead, harness, conversation, state: live | stopped | blocked | unknown,
                  reason?, cwd, launchCwd?, pane?, tmuxSession, mode, group, regroup?, waitsForAnswer?, archived?}]
work              [{project, live: {commit, tag, at}, notLive, shipsNext, delivery: {mode, state, next, pushed, ci,
                  deployment, gateFailed}, branches, items: [{id, title, milestone, blocked, plan, review, pr, session}]}]
rolesWithoutSession
                  the roles of the report that have no session
next              the commands that are left to run
problems, warnings
instructions      the command that prints how to report this
```

- A role without a session is no problem. Only when the workspace has no session at all does `next` name
  `session start --harness HARNESS`.
- While `changing` is true, as during a [`session restart`](#session-restart), the text says so in one line. `next`
  names no start and no `wake resume`, and the problems `session-blocked`, `working-directory-not-reached`,
  `settings-not-applied` and `group-unverified` are left out, because the command can cause them. Run `status` again
  when it ends. A command that only waits for sessions to be idle does not count: with `--all` it pauses the wakes of the
  workspace meanwhile, and `next` can name `wake resume`.
- Null means unknown. When `running` of the runner is null, only `reason` is there too; the other fields are those of
  `delivery-kit status`. In `live`, all fields null means that nothing is deployed or tagged.
- `session` of a question is the asker, or the lead it passed to when the asker left; of a message, the
  session it was sent to with `--harness`, else null.
- `live` is what Delivery Kit deployed last, else the newest tag on the default branch, and `shipsNext` has the
  subjects of the commits after it. Those that Delivery Kit pushed already are in `notLive` instead: their deployment runs,
  failed or was skipped, as for a change of the documentation only. `delivery` is null for a project without Delivery Kit. Its `gateFailed`
  tells that the gate failed for the local HEAD, which then does not ship. `branches` lists the
  local branches with their own commits or worktree. Git is read without a fetch.
- `plan` and `review` of an item are as in [work list](#work-list). The text says that an item needs a plan or a review, that
  its plan waits for the user's approval, or that its review requires changes.
- `pr` of an item that needs a [pull request](work-files.md#pull-requests) is `{number, state}`, else null. `state` is `draft`,
  `waits-for-review`, `changes-requested`, `approved`, `merged`, `closed`, `none` or `unknown`. It is that of the open pull
  request from the item's branch in the same repository into the default branch, else of the merged one, else of the newest.
  `status` asks GitHub once for each project with such an open item, for at most 10 seconds, and else not at all. Without an
  answer, as offline or without `gh`, the state is `unknown`, a warning gives the cause, and the report stays complete.
- The warning `work-file-invalid` is as in [work list](#work-list).
- `group` is `{state: verified | unverified | none | unsupported, directory, reason?}`, the
  [group](../design/architecture.md#session-groups) of the session in the Claude or Codex app, and `regroup`
  the last [regroup](#session-regroup) of its conversation.
- `waitsForAnswer` is true for a live Claude, Grok or Vibe session that shows a question to the user, and for a Codex one that waits
  for an answer or an approval. For a Pi Roam one it is true while a request of its tools is in the Inbox of the server's
  owner. A stopped session with
  a `pane` crashed or was exited and left one behind. Its next start uses it again, and `session stop` closes it.
- `archived` is true for a session that the user [archived](#archived-sessions) in the Claude app, Codex or Pi Roam. `next` names no
  start of it.

`status` exits 0 when it read every source, whatever it found, and 1 with `complete: false` when it could not.
Each unreadable source is a problem whose code ends in `-unavailable`. Without a report it refuses, as with
`address-unknown` or `config-missing`. A root without a store reports `absent`, one without tmux has no panes,
and without a Codex server its sessions get a warning.

A session whose harness does not have its conversation gets the warning `conversation-missing`, as before its
first launch, unless it runs: Claude saves a conversation only at its first turn. A Codex or Pi Roam session without its conversation cannot start, so `next` has the commands that
replace it. One whose Claude or Codex conversation could not be read gets `conversation-unknown`.
A broken [connection file](messages.md#connection-file) is `connection-invalid`.
The sessions' other findings are in [problems of sessions](#problems-of-sessions). `wake-service-unreachable`
and `wake-service-incompatible` report [wake service problems](service.md#compatibility) for Claude, Grok, Pi, Pi Roam and Vibe.

`status` and `check` report `state-missing` when the workspace was in use and its [state](configuration.md#state) is
gone: the registry, although the store has sessions, the store, although the registry has sessions, or the content of `.coordination-kit/`, although `init`
changed the `.git/info/exclude` of the root. Restore it from a
[backup](../guides/operations.md#back-up-verify-and-restore-the-store), or join the sessions again. A fresh clone has
none of these signs, unless you added `/.worktrees/` to that file by hand; `init` ends the report. Neither has a workspace whose `.gitignore` has
`.worktrees/`.

## Sessions

A session is a harness and a conversation ID. It works at one [address](#addresses), which has at most one
session per harness, so its role and harness name it: commands take `ADDRESS --harness HARNESS`, and text shows
`ADDRESS (HARNESS)`. Its [title](../design/architecture.md#session-identity) in its tmux window, harness or Pi Roam
server is the base of its role: the project ID for a project with one role and `SHORT-ROLE` for a project with several.

JSON output also has a key for each session, in `name`, `session`, `lead`, `takenBy` and similar fields: the base, else
`BASE-HARNESS` when another session has that. It is unique in the workspace and stays until the session is removed or a
rename changes the base. No command takes it, and [`session list`](#session-list) maps it to the role and harness. Text
shows the key only for a session that is gone. A key that another role's session has is refused with
`session-name-taken`.

The lead is the session that joined first, unless [`session lead`](#session-lead) or
[`session start --lead`](#session-start) chose another. Stopping a session does not remove it, so its next start
resumes the conversation.

A session runs when the process that holds its [connection](messages.md#connection-file) lives (Claude, Pi
and Pi Roam), the Codex control socket lists its thread as loaded (Codex) or a Grok or Vibe
process whose command line opened its conversation, or that Grok lists with it, lives. The app server keeps the thread of an ended session loaded, so a Codex session that
[`session stop`](#session-stop) ended counts as stopped until its next `session start` or `session join`. So does a Pi Roam session that it ended,
until the server says that the user restored it or, when the server cannot be asked, its connection lasts 10 seconds. For launch and `status` observation, a Pi Roam session's socket `list` state takes
precedence: `idle` and `working` are live, `archived` is stopped, and `missing`, an unreadable reply
or an unknown state is blocked. A Claude session
without a connection file is assumed to run while its conversation exists or
its transcripts cannot be read: it keeps its items and taken messages, but messages are offered to, and wakes
go to, a session known to run first, and a wake to it is refused with `manual-list-required`. It does not
keep a rename or `project remove` from proceeding. For Codex, the state is unknown while the control
socket does not answer; for a connection, it is unknown while its file or process cannot be read.
The kit checks this only when it is needed.

### session join

```text
coordination-kit session join [ADDRESS]
coordination-kit session join ADDRESS --harness HARNESS --conversation ID
```

Adds the calling session to an address, or resumes its membership without one, then records
the session start. It is for a session that you opened yourself: [`session start`](#session-start) joins those it starts. It prints whether the session joined or was already a member, what waits for the session, the
next command and, under `For agents:`, the rules for its work. [`instructions show work`](#instructions-show) prints only
the rules, for a session that `session start` joined or whose context was compacted. The JSON of a join is

```text
{schema: 2, joined, address, session: {name, harness, conversation, lead, joinedAt},
 items: ["PROJECT:WORK_ID"], lost: [{item, session}], counts: {messages, questions},
 cleared?: {from}, replaced?: {from}, instructions?, warning?, next}
```

- `joined` is false when the membership already existed. `counts.messages` counts the role's open
  messages that wait for this session, without those for information only. `next` names the next command: `msg list` with such
  messages, else `question list` with pending questions, else `work show ITEM` for the
  session's first item, else null.
- `items` are the open items the session has. `lost` are those another session, named in
  `session`, took from it since its last start and still has; the join records a new start, so the
  next join lists none.
- A session that is already a member resumes. Another address is `session-in-role`, with its present one
  as `reason`. A session that is no member and gives no address is `caller-unbound`.
- A Claude session whose transcript proves its `/clear` from a member's conversation keeps that
  membership: its first command records the new conversation, and when that command is `session join`
  the JSON adds `cleared: {from}`.
- With `--harness` and `--conversation`, a caller joins another session, also before it starts, and the join
  counts as its start, also for a member. Only the operator or a session of the [coordinator](configuration.md#coordinator) may;
  another caller is `caller-unauthorized`. Another harness name is a usage error. The output has no `instructions`.
- The registry stores no directory for a session: it works in its project's directory in the primary
  checkout ([working directories](configuration.md#working-directories)), whatever directory it joins
  from. A Pi Roam session whose folder is outside the workspace is moved to that directory from its next turn, because
  its server [connects sessions](messages.md#pi-and-pi-roam) by folder. The join also sets the
  [Session defaults](configuration.md#model-and-effort) of the workspace's Pi Roam project. When either fails, the join holds
  and `warning`, a line on stderr in the text, says why.
- `instructions` is all that an agent needs that knows nothing of the kit: the exact command, also for linked
  worktrees, the paths of its project and role [instructions](configuration.md#instructions), and the rules.
- A role has at most one session per harness. A new conversation takes the place of a session on its harness that
  has stopped: it keeps the session's key, lead, messages, items and questions, and the JSON adds
  `replaced: {from}`. While the session runs, or a Codex session may run, the join is `session-running`. A Claude
  session only assumed to run hands over, and its next command is `caller-unbound`.
- Sessions may join at the same moment. `registry-conflict` means that the same conversation did, or
  that the registry changed while a session was moved; run the command again.

### session remove

```text
coordination-kit session remove
coordination-kit session remove ADDRESS [--harness HARNESS]
```

Removes the calling session, or that of `ADDRESS`, from its address and removes its wake file, connection file and wake lock. The store
records the removal: the open messages sent to that session alone close,
the messages it had taken return to `sent` and wake a running session of the role, its items have no
session, and its pending questions pass to the lead. The JSON is
`{schema: 2, session, address, harness, lead, warnings}`, where `lead` is the role's lead afterwards or null. A session
may name itself or a [one-off session](#one-off-tasks); naming another needs the operator or a session of the
[coordinator](configuration.md#coordinator) (`caller-unauthorized`), and another session known to run, not only assumed to, is
`session-running`. The operator must give an address (`session-required`). An address with several
sessions needs `--harness` (`harness-required`), and one without such a session is `session-missing`. A removal that stopped part way finishes when repeated.

The removal of a [one-off session](#one-off-tasks) also archives its conversation in Codex, Pi Roam or Vibe. When that fails, the session
is still removed, and `warnings`, `[{code, message, subject}]` and in text on stderr, has `conversation-not-archived`. The conversation
stays unarchived when the session removes itself, because its turn still runs, and when a session of a role is removed.

### session list

```text
coordination-kit session list [ADDRESS...] [--harness HARNESS]
```

Prints every project and role, or those named, with the sessions in the [registry](registry.md), and with
`--harness` only that harness's sessions and the roles that have one. Needs no session. `revision` is the registry revision. `workspace` and
`stateDir`, Coordination Kit's own state folder, are absolute paths with links resolved; other
kits derive their state folders from `workspace` as `<workspace>/.<kit>/`
([kit state](configuration.md#kit-state)).

```text
{schema: 3, workspace, earlierRoots, revision, stateDir, codexControlSocket,
 projects:  [{project, path, branch, short, name, instructions}],
 roles: [{address, project, short, role, default, base, cwd, codexNativeCwd, claudeLaunchCwd,
          instructions,
          sessions: [{name, harness, conversation, lead, joinedAt, clearedFrom, codexResetFrom,
                      frontend}]}]}
```

- `earlierRoots` lists the folders that the workspace [moved away from](#workspace-move), not those that only a project
  came from. One that is a workspace again is
  left out, except the old folder of a move that is unfinished.
- `role` is null for a project's only role. `base` is the title of its sessions. `sessions` has
  the lead first; it is empty for a role without sessions.
- `short` and `name` are the project's configured
  [short and display names](configuration.md#projects-and-roles), each defaulting to its ID.
- `cwd` is where the role works, its project's directory in the project's primary checkout
  ([working directories](configuration.md#working-directories)), reported whether or not it exists.
  `codexNativeCwd`, where a Codex conversation is saved, and `claudeLaunchCwd`, where the kit starts a
  Claude session, are always `workspace`, so the apps group every session by workspace.
- A project's `instructions` are its [project instructions](configuration.md#instructions), which apply
  to every role of the project; a role's are its own, null for the role of a project without `roles`.
  Each is null when the file is missing.
- `codexControlSocket` is the control socket path, with which `session start` starts the first Codex session,
  or null when no valid [socket setting](#codex-control-socket) gives one.
  `stateDir` is reported before the state folder exists, and a root without a registry reads as
  revision 0 with no sessions.
- `clearedFrom` lists the conversations a Claude, Grok, Vibe or Pi session was cleared from and
  `codexResetFrom` the proven Codex reset predecessors, oldest first, each at most 16. `frontend` is
  the process that shows the session, `{conversation, cwd, pid, startTime}`: for a Vibe session its [relay](messages.md#vibe-relay), for a Grok session its [companion](messages.md#grok-companion), for a Pi session the Pi process that its connection
  recorded for its current conversation, for a Pi Roam session the server that connected it; else null. The kit uses it to find
  a session's terminal and to see that a session is connected. A project's `branch` is its checkout's
  [default branch](configuration.md#remote-and-default-branch). All paths are absolute.

### session lead

```text
coordination-kit session lead ADDRESS... --harness claude|codex|grok|pi|pi-roam|vibe
```

Makes the session of that harness the lead at each address, and of every role of a `PROJECT`. It changes the registry
only and starts nothing. Where a role has no session on that harness, it changes no lead and is refused with
`session-missing`, whose `reason` gives the command that starts one: [`session start --lead`](#session-start). The
former lead keeps running and comes next after the new one; `session stop ADDRESS --harness OLD` stops it. What a
session took, its items and its questions stay with it, and the messages that no session has taken go to the new lead,
which is woken for them.

The JSON is `{schema: 2, leads: [{address, lead, harness, previous, previousHarness}]}`, where `previous` equals
`lead` when that session led already. `registry-conflict` means that the registry changed meanwhile; run the command
again.

### Codex control socket

Wakes, `session list` and `status` use `$CODEX_CONTROL_SOCKET` when it is set, else
`$HOME/.codex/app-server-control/app-server-control.sock`. A set `CODEX_CONTROL_SOCKET` that is
not a nonempty absolute path, or an unset or relative `HOME` without it, never falls back to the default. It affects only Codex:
`session start --harness codex` refuses with `codex-control-socket-invalid`, a start of several harnesses reports
its Codex sessions as blocked, and `status` reports `codex-socket-unavailable`, each with the reason. When the path is a link, as Codex makes for a path that is too long
for a socket, the kit connects to its target. A `CODEX_CONTROL_SOCKET` that leads to the same socket as the default path counts as the default path, because Codex takes another spelling for a remote server. A target of more than 107 bytes (103 on macOS) cannot be
connected to, which `status` and `session start` give as the reason.

## Run sessions

These commands run sessions in tmux, or on a Pi Roam server, as [running sessions](../guides/run-sessions.md)
describes. Sessions that you start yourself and that run [`session join`](#session-join) need none of them.
[Launch design](../design/architecture.md#launch) has the reasons.

`session stop`, `restart` and `regroup` wait up to 10 minutes for the selected sessions in parallel.
They act on each idle session as soon as possible. `stop --all` waits until all are idle, and `regroup`
waits only to correct a Claude or Codex group.

A session is busy during a turn or a command you typed after `!`, in copy mode or while it has a
[pending question](#questions). A Pi Roam session is also busy while a request of its tools waits for you, because an
archive would close that. These conditions also count as busy when the kit can detect them.

- A dialog in Claude, Codex or Pi, and a question or approval in Grok or Vibe.
- An unsent draft in Claude, Codex, Grok or Pi. Drafts in other frontends of the same Codex conversation are invisible.
- A Claude background job such as a shell, monitor or subagent. This doesn't delay `regroup` or the end of a
  [one-off session](#one-off-tasks), since only exiting Claude stops the job.

After 5 seconds in text mode, stderr lists each busy session and the reason, for example
`waiting for ada (claude): The session has a pending question`. A session still busy at the timeout
keeps running and the command exits 1.

`session start`, `stop`, `restart` and `regroup` hold one lock while they act, but not while they wait for a session.
`start` waits up to 10 seconds for another command and then fails. The others wait 60, and then report the
session as blocked or skipped. Their reports, in JSON, have `ok`, `sessions`, `problems`, `warnings` and the fields below. `ok` is true
when `problems` is empty. Each session has its `name`, `address` and `harness`. `start` and `restart` add `state`,
`pane?`, `tmuxSession`, `group` and what they did as `action`; `stop` and `regroup` add the fields below.

When `stop`, `restart` or `regroup` selects the session that runs the command, it does the others first. Then a
detached process in the tmux server does that one, by the same rule. Its `state`, or for `regroup` its `action`, is `scheduled`,
`detachedOutput` names the file with the output, and [`status`](#status) shows the outcome.

### Differences between the harnesses

Claude, Codex and Pi Roam sessions have the same commands and reports. These differences stay, and [those of Grok Build](#grok-build) follow:

| Subject                                           | Claude                               | Codex                                                     | Pi Roam              | Reason                                                                       |
| ------------------------------------------------- | ------------------------------------ | --------------------------------------------------------- | -------------------- | ---------------------------------------------------------------------------- |
| Where a session runs                              | tmux                                 | tmux, with its turns in the app server                    | The server           | Pi Roam has no terminal interface for a session                              |
| What `session stop` does                          | Ends the process                     | Ends the process, and with `--now` the turn in the server | Archives the session | Only an archive ends the worker and the wakes of a Pi Roam session           |
| When the lead of an archived session passes       | At its next wake or within 5 minutes | At the next `session stop` of it                          | At once              | Codex does not tell the kit of an archive                                    |
| A start of an archived session                    | Resumes it                           | Codex asks in the window whether to unarchive it          | Restores it          | Codex leaves that to the user                                                |
| [Group](../design/architecture.md#session-groups) | Corrected by `start` and `regroup`   | Corrected by `start` and `regroup`                        | Left as it is        | The user arranges the sessions on the server's page                          |
| Update before a start                             | Yes                                  | Yes                                                       | No                   | An update restarts the server, with the sessions of every workspace          |
| Configured effort of an existing session          | Applied                              | Left as it is                                             | Left as it is        | The others keep the effort in the conversation, where the user can change it |
| Directory trust                                   | Asked                                | Asked                                                     | Not asked            | Pi Roam has no such question                                                 |
| One-off session that ended                        | Stays in the list                    | Archived                                                  | Archived             | The kit knows no command of Claude that archives one                         |

#### Grok Build

- No message wakes a session that you opened yourself, or one whose window has several conversations open, as after `/new`.
  Its messages wait for `msg list`. `session restart` brings the wakes back.
- A notice never comes into a running turn, but after it.
- `work review` cannot run on it: with a Cursor sign-in, Grok refuses `--json-schema`, which the report needs. The
  configuration refuses `grok` as `review.harness`.
- The kit ends Grok with a signal and presses no key in it. It sets no title, no group and no archive: use `/rename` in the window for a title.
- The configured model and effort apply at every launch to new conversations. Existing ones keep their own.

### Archived sessions

Archiving or ending a session in the Claude app only disconnects Remote Control, which Claude records in the transcript.
From then on the kit counts the session as stopped: its role's messages go to the next session that runs, and its work
items are free. The [wake service](service.md) sees the archive at the next wake, and within 5 minutes, and has a
detached [`session stop`](#session-stop) end the process once it is idle, which keeps the conversation. A session that
is no longer archived by then keeps running, and keeps its lead.

The stop of an archived session, of any harness, makes the first other live session of the role the lead when the archived one led, and
adds the `leads` of [`session lead`](#session-lead). Without another live session the lead stays, the messages wait and
a send reports `session-not-running`.

A launch by the kit after the archive, a reconnected Remote Control or a prompt that the user types there ends this
state. `session start ADDRESS --harness claude` brings the session back. When its process still runs, the start ends it
first, or is blocked while it is busy: [`session restart`](#session-restart) waits until it is idle.

A conversation that the user archives in Codex counts as stopped too, also while its window is open, until the user
unarchives it. The kit reads that from Codex's `archived_sessions` folder. `session start ADDRESS --harness codex` opens it, and Codex asks there whether to unarchive it. `session stop` of it ends its process.

A Pi Roam session that the user archives there is stopped too, and `session start ADDRESS --harness pi-roam` restores
it. When it led its role, a detached `session stop` passes the lead. `session stop` also archives a Pi Roam session. The kit records which of the two it was, so a start of
all sessions restores only those that it stopped itself. A start also moves a session whose folder is outside the
workspace, as after a rename of the workspace's folder, to the role's folder from its next turn. An archive of a session that the kit has not started since 0.45.0 counts
as its own stop.

`session start` and `session restart` without `ADDRESS` leave out the sessions that the user archived, each with the
warning `session-archived`.

### session start

```text
coordination-kit session start [ADDRESS...] [--trust PATH]...
coordination-kit session start [ADDRESS...] --harness HARNESS [--lead] [--model MODEL] [--effort LEVEL] [--trust PATH]...
coordination-kit session start ADDRESS --harness HARNESS (--task TEXT | --task-file FILE) [--model MODEL] [--effort LEVEL] [--trust PATH]...
coordination-kit session start ADDRESS --harness HARNESS --work WORK [--reassign] [--model MODEL] [--effort LEVEL] [--trust PATH]...
```

Starts the [selected](#selection) sessions that do not run, which resumes their conversations. It creates none and fails
when the addresses have no session. With `--harness` it creates one at each address that has none on that harness.
Running sessions stay as they are, so it is also the command after a reboot or a crash. An
[archived](#archived-sessions) session starts only when `ADDRESS` names it. The harnesses of the sessions that it
launches, except Pi Roam, are [updated](configuration.md#user-configuration) first.

With `--lead` each of those sessions that is live then becomes the lead of its role, as [`session lead`](#session-lead)
does, and the report adds the same `leads`. A role whose session is not live keeps its lead, which is the problem
`lead-not-changed`. Without `ADDRESS` it does so for every role.
Without `--lead` no lead changes.

`--model` and `--effort` choose the [model and effort](configuration.md#model-and-effort) of the sessions that this start
creates, before the settings, which stay as they are. An existing session keeps its own, so when a selected role has one
on that harness, the command starts nothing and refuses with `session-exists`: change the model inside that session.
A Vibe session that never opened its conversation, as with an unknown model, has none to keep and takes the new one.

A start waits up to 10 seconds until Vibe opened its conversation, which takes about 2. When Vibe says instead that it
could not, the start and `status` report the session as `blocked` with what Vibe says. Correct that and run the start
again: it ends that Vibe and opens the conversation. The same holds when Vibe's app server ended.

The start also waits that long until a Grok or Vibe session is connected to the [wake service](service.md). One that is not
is the problem `session-not-connected`. Each start of a Vibe session puts the kit's [relay](messages.md#vibe-relay) into it,
and each one of a Grok session runs the [companion](messages.md#grok-companion) beside it.

`--task`, or `--task-file` with `-` for standard input, starts a [one-off task](#one-off-tasks). `--work`
starts a [one-off session for a work item](#one-off-sessions-for-work-items).

A selected project whose ID [another workspace](configuration.md#projects-and-roles) has too is refused with `name-taken`,
here and in [session restart](#session-restart).

Without `ADDRESS` it takes every address, and also starts the delivery runner when the
workspace [manages it](../guides/delivery.md). It resumes paused wakes once every selected session is verified,
and gives each launched session its [startup instructions](../design/architecture.md#startup-instructions).

The report adds `runner`, `{action: kept | started | blocked, pid?, reason?}` or null when it was left alone, and
`wakes`, `{paused, resumed, reason?}`. Under "Next" the text says how to open the tmux sessions, and names the Pi Roam server, which a session has as `server`.

| `action`    | Meaning                                                                                      |
| ----------- | -------------------------------------------------------------------------------------------- |
| `created`   | The start made the conversation                                                              |
| `started`   | The start resumed the conversation                                                           |
| `kept`      | The session ran already                                                                      |
| `continued` | A Claude session that an earlier start left outside its working directory went on from there |

`--trust PATH` says that the user agreed that the harnesses of the selected sessions trust exactly this
directory, with any skills and plugins in it. One below a [trusted parent](configuration.md#user-configuration)
counts as named. When Claude, Codex or Pi does not trust a directory, `session start`
asks in a terminal, and only `y` or `yes` agrees. Without a terminal the session is not started, and
`directory-not-trusted` gives the command to run once the user agrees. A PATH that no selected session uses is
refused with `trust-unused`. Pi Roam asks nothing.

Grok and Vibe ask in their own window, and the session is `blocked` until the user answers there, which they save, or agrees to
`--trust PATH`. Vibe does not save a directory that `--trust` or a trusted parent names, so the yes holds for that launch.
A later start needs it again.

Each launched Claude pane is watched for up to 60 seconds. The kit confirms Claude's development-channels
warning when it names exactly the `coordination-kit` server; any other prompt blocks the session until the
user answers it. A Pi session must prove itself within 30 seconds. A Pi Roam session gets its messages once its
server connected it to the [wake service](service.md), for which the start waits up to 10 seconds.

### One-off tasks

`session start ADDRESS --harness HARNESS --task TEXT` runs a task in a session of its own, whether or not the role has a
session on that harness. `ADDRESS` is one role, `PROJECT` alone being the [default role](#addresses). The task gets the
address of the role plus `/task-N`, such as `dashboard/task-3` in a project with a single role and `game/art/task-4` in one
with several, and the report prints it. `N` counts up in a project and is not used again. With Vibe, a task needs an
installation that the [relay](messages.md#vibe-relay) can use, else the start is refused with `session-not-connected`.

The session has the working directory, instructions and settings of the role, but gets none of its messages and work items.
In the harness's app and as its tmux window it is called like a session of the role with `-task-N`, as in
`dashboard-task-3` and `game-art-task-4`.

The task is a message from the caller, whose ID the session has as `task` in the report. It asks the session to send the
result to the sender, or to the role when the operator started it, and then to close the message. One that stops earlier
sends the reason and leaves the message open. `msg close` of it, by
anyone who may close it, has a detached [`session stop`](#session-stop) end the session once it is idle, however long
that takes. That stop also removes the session and its address. The conversation stays in its harness, in Codex, Pi Roam and Vibe in the archive. A task that
is not closed stays: idleness does not end it, and after a stop or a crash the next start resumes it. `session restart`
never removes it. To end a task early, any session of the workspace, or the operator, can run `session stop` and then
[`session remove`](#session-remove) with its address, which archives the conversation too.

`--all` and a start without `ADDRESS` include the open tasks. In `session start`, `stop`, `restart`, `regroup` and
`instruct`, `PROJECT` and `PROJECT/ROLE` do not: give the address of the task. `status` and `session list` show the tasks of a
role with it. A task has no lead, so `lead` is false for its session. No other session can join a task (`address-unknown`), and no message can be sent to one that ended
(`session-missing`). While a task of the project is open, `project rename`, `role rename`, `role remove`, a move of the project
and a `role add` that names its first role are refused with `task-open`.

### One-off sessions for work items

`session start ADDRESS --harness HARNESS --work WORK` gives an open work item to a session of its own and tells it to work on
the item. Everything about [one-off tasks](#one-off-tasks) holds for it, except for what this section says. A bare `WORK_ID` is of the
project of `ADDRESS`.

`ADDRESS` must be the role that owns the item (`owner-mismatch`, whose `reason` has the right command). The session gets the
address of the role plus the ID, such as `ada/ada-0012` or `game/art/game-0012`. Its harness and tmux window call it like a
session of the role, with the ID behind that name, as in `game-art-game-0012`, or by the ID alone when that begins with the
name and a dash, as `ada-0012` does for the role `ada`. An item whose ID is `task-` and digits is refused with `name-reserved`.

The start follows the rules of [work take](#work-take) for `--harness`: who may give the item, that a proposed item
becomes approved, and that an item of a session that runs needs `--reassign`. It refuses before it updates or creates
anything. When it fails later, the same command goes on with the same session, and ignores `--model` and `--effort` once
that exists. A session that did not get its item is the problem `work-not-assigned`, and an assignment that
[work sync](#work-sync) could not share is `work-not-synced`. A session that runs, but whose wake
failed twice, a second apart, may not see its message, which is `session-not-woken`. A session that does not run or has not
connected yet is no such problem, because it gets the message when it connects or starts. In both cases the session has its
item. The report has the item as `item` and the ID of the message as `task`.

The session gets one message, with the item, the command that `work take` names next, or the steps to an approved
[plan](work-files.md#plans), whether the item needs a [review](work-files.md#reviews), and what ends the session. It
closes that message when it starts, which ends nothing. When the session loses the item, the message closes too. It sends
no result: that is in the work file. An open message
[to the item](messages.md#send-a-message) follows the item: it goes to the session that has it, and to the role while that
session does not run or when no session has the item.
The session can run the `work` commands on its own item only.

The session ends once it is idle and has lost its item: the item is closed, dropped or given to another session. Every
`work` command that changes an item or syncs, `session start --work`, and `msg close` of a message to one session have a
detached `session stop` end each one-off session whose item is lost or whose task is closed, also one that an earlier
stop missed. The stop waits for as long as the session is busy, and leaves a session that has its item again. When a
stop cannot be scheduled, or the kit cannot tell which sessions are finished, a warning on stderr has the command to
run.

A `session stop` before the item ends keeps the session and the item, which another session can then take. A session
that never got its item, because its start failed, does not end by itself: repeat the start, or run `session stop` and
then [`session remove`](#session-remove). A removal leaves the item without a session.

### session stop

```text
coordination-kit session stop ADDRESS... [--harness HARNESS] [--now]
coordination-kit session stop --harness HARNESS [--now]
coordination-kit session stop --all [--now]
```

Ends each selected session once it is [idle](#run-sessions). With `--now` it does not wait, and interrupts a running
turn. Without it, a session whose turn begins just before the end is waited for again. Pi Roam has no archive with a condition, so a turn that begins in the instant of the archive is cut. It needs no model turn. The sessions stay registered, and the next start resumes their conversations, except that a
[one-off session](#one-off-tasks) is removed once its task is closed or its item is no longer its own, also when it had
stopped already. Its conversation is then archived in Codex, Pi Roam or Vibe, where you can unarchive and resume it.
It then closes the session's tmux window, or only its pane when the window has others. That includes the window that a
session left when it crashed or you exited it, which stays open until then so that you can read it. A pane whose own shell
goes on, where you started the session yourself, stays.
`--all` pauses wakes and ends no session before all are idle. When one stays busy, every session and a managed runner go on,
and the wakes are as before. Otherwise it then stops a managed runner once every project is idle. The wakes stay paused, also
when you interrupt the command, until the next `session start`.

| Field         | Value                                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------- |
| `state`       | `stopped`, `scheduled`, or `blocked` with a `reason`                                                                |
| `action`      | `already-stopped` when the session did not run                                                                      |
| `endedBy`     | The step that ended the session: `exit`, `sigterm` or `sigkill`, or `archive` for Pi Roam                           |
| `interrupted` | `true` when `--now` interrupted a turn                                                                              |
| `draftLost`   | `true` when `--now` ended Claude, Codex or Pi with text at its prompt, or in a dialog of Pi, that was not submitted |
| `paneClosed`  | `true` when the pane that the session left was closed                                                               |
| `removed`     | `true` when the session was removed, because its one-off task or work item is finished                              |

A Pi Roam session that cannot be asked because the server does not answer is `blocked`, unless `session stop` ended it
before. A session with several processes, or with one that cannot be read, is `blocked` and gets no key and no signal.
`runner` has the `action` `stopped`, `already-stopped` or `blocked`, and `runner` and `wakes` are null without
`--all`.

### session restart

```text
coordination-kit session restart ADDRESS... [--harness HARNESS] [--now]
coordination-kit session restart --harness HARNESS [--now]
coordination-kit session restart --all [--now]
```

Stops each selected session once it is [idle](#run-sessions), or with `--now` at once, and starts it again, so that
their conversations go on with the installed kit and the current settings, in the same tmux window. One that does not run is started too, except
an [archived](#archived-sessions) one that no `ADDRESS` names. `--all` pauses wakes before it waits, and at the end
restarts a managed runner. Any restart resumes paused wakes once its sessions are verified, as a start does. The report is that of [`session start`](#session-start), with
`endedBy`, `interrupted` and `draftLost`. A session that did not stop is `blocked` and still runs. When the start fails
as a whole, the error names the command that starts the stopped sessions.

### session regroup

```text
coordination-kit session regroup ADDRESS... [--harness HARNESS]
coordination-kit session regroup --harness HARNESS
coordination-kit session regroup --all
```

Puts live sessions under their [group](../design/architecture.md#session-groups) in the Claude or Codex app,
without a launch or a stop, each once it is [idle](#run-sessions). It does nothing for the other harnesses. It exits 1 when a session is `skipped` or `failed`, or its startup instructions were not sent.

| `action`    | Meaning                                                                                              |
| ----------- | ---------------------------------------------------------------------------------------------------- |
| `regrouped` | The group was corrected and verified, or a session outside its working directory was moved there.    |
| `unchanged` | The group is verified, or the session has none or does not run. Nothing was typed or written.        |
| `skipped`   | The session was still busy after 10 minutes, or could not be verified. Nothing was typed or written. |
| `failed`    | A step failed. `reason` names the step and how to finish.                                            |
| `scheduled` | A detached `session regroup` finishes it once the session is idle.                                   |

### session instruct

```text
coordination-kit session instruct ADDRESS... [--harness HARNESS]
coordination-kit session instruct --harness HARNESS
coordination-kit session instruct --all
```

Writes the [startup instructions](../design/architecture.md#startup-instructions) of each selected session, and
sends them, or what changed since the last copy, to each one that is live, verified and runs with its
[settings](configuration.md#settings-of-a-live-session). Each session has `instructions`, `{path, hash}` or null
when they cannot be read or written, and `startupMessage`, whose `state` is `not-sent` with the reason for any
other session, and `unverified` when the send itself failed. Both exit 1.

### session observe

```text
coordination-kit session observe --pane %ID
```

Records the thread that a Codex session runs after `/clear` or `/new`. You do not run it: `session start`
installs tmux hooks on the title and the end of each Codex pane that run it. It verifies the pane, its process and the new
thread, records the thread in the [registry](registry.md#how-sessions-change), repairs the thread's name and group,
gives the new thread the [configured model and effort](configuration.md#model-and-effort), and sends it its startup
instructions. When Codex refuses the model or effort, the JSON has a `warning`, and tmux shows it.

When the pane's process ended, as after `/quit`, and no other process runs the session, it records the session as
stopped, as `session stop` does: messages wait for the next `session start`, although the Codex app server keeps the
thread loaded for a while.

| `state`      | Meaning                                                  | Exit |
| ------------ | -------------------------------------------------------- | ---- |
| `unmanaged`  | The pane is not a managed Codex pane of the workspace    | 0    |
| `unverified` | The pane, its process or the new thread was not verified | 1    |
| `verified`   | The pane runs the session's recorded thread              | 0    |
| `rebound`    | The thread that the pane runs was recorded               | 0    |

It sets the pane option `@codex-thread-short` for a tmux title format: the last 12 hexadecimal digits of the
verified ID, or empty. Hide it for a dead pane with `#{?pane_dead,,#{@codex-thread-short}}`.

### Problems of sessions

The commands above, `check` and `status` report these codes, each with the session, address, project or file to
fix as `subject`:

| Code                                               | Meaning                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude-settings-invalid`                          | A Claude settings file that a [launch from the root](../design/architecture.md#working-and-launch-directories) needs is invalid or has an unsupported `SessionStart` hook or `autoMemoryDirectory`.                                                                                                                        |
| `codex-pane-hook-failed`                           | The hook of [`session observe`](#session-observe) could not be installed. The session runs.                                                                                                                                                                                                                                |
| `codex-thread-name-failed`                         | A Codex thread was not named.                                                                                                                                                                                                                                                                                              |
| `conversation-not-archived`                        | A warning: a [one-off session](#one-off-tasks) of Codex, Pi Roam or Vibe was removed, but its conversation was not archived. The message says how to do it.                                                                                                                                                                |
| `codex-turn-not-interrupted`                       | A stopped session's turn can still run in the Codex app server.                                                                                                                                                                                                                                                            |
| `connector-invalid`                                | A Claude session's connector cannot be configured.                                                                                                                                                                                                                                                                         |
| `conversation-missing`                             | The Pi Roam server has no such session. As a warning of `status`: the harness has no such conversation.                                                                                                                                                                                                                    |
| `delivery-check-failed`                            | Delivery Kit's check did not run.                                                                                                                                                                                                                                                                                          |
| `delivery-unavailable`                             | Delivery Kit did not describe the runner.                                                                                                                                                                                                                                                                                  |
| `directory-not-trusted`                            | The harness does not trust a directory, and the user has not agreed to it. The other sessions still start.                                                                                                                                                                                                                 |
| `group-unverified`                                 | The [group](../design/architecture.md#session-groups) of a live session cannot be verified. The session works.                                                                                                                                                                                                             |
| `harness-not-updated`                              | A warning: the [update](configuration.md#user-configuration) of a harness failed, and its installed version started.                                                                                                                                                                                                       |
| `harness-unavailable`                              | A warning of `check`: the command of a harness that a session or a setting needs is not on the `PATH`.                                                                                                                                                                                                                     |
| `instructions-not-sent`                            | A session's startup instructions were not sent.                                                                                                                                                                                                                                                                            |
| `kit-missing`, `kit-unreadable`, `kit-unsupported` | Delivery is configured, but the root has no Delivery Kit. Or, also without delivery, that one is unreadable, has an unaccepted version, or lacks the copy of this kit that it calls.                                                                                                                                       |
| `lead-not-changed`                                 | `session start --lead` left the lead as it was.                                                                                                                                                                                                                                                                            |
| `notify-address-unknown`                           | An entry of `launch.delivery.notify` is no address of the workspace.                                                                                                                                                                                                                                                       |
| `notify-different`                                 | A warning of Delivery Kit: the running runner has other `notify` addresses. Its text says how to change them.                                                                                                                                                                                                              |
| `pi-roam-defaults-not-set`                         | A warning: the [model and effort](configuration.md#model-and-effort) were not set in the Session defaults of the Pi Roam project.                                                                                                                                                                                          |
| `pi-roam-plugin-different`                         | A warning of `check` and `status`: the [plugin](../guides/run-sessions.md#set-up-pi-roam) of the Pi Roam server works but is of another release than the kit. The message has the commands that replace an older one, or that upgrade the kit of the workspace to a newer one.                                             |
| `pi-roam-project-not-changed`                      | A warning of [`workspace move`](#workspace-move) and [`project rename`](#project-rename-and-role-rename): the Pi Roam project of the workspace has its old name or folder.                                                                                                                                                 |
| `pi-roam-unavailable`                              | The Pi Roam server cannot be asked, has a [plugin](../guides/run-sessions.md#set-up-pi-roam) that is too old or too new for the kit, or reports a state that this version does not know. `check` reports only the plugin.                                                                                                  |
| `regroup-failed`, `regroup-skipped`                | See [`session regroup`](#session-regroup).                                                                                                                                                                                                                                                                                 |
| `remote-control-origin-rejected`                   | Remote Control is on, a Claude session launches in the root, and the root's `origin` URL has a path segment named `.git`, which Remote Control refuses.                                                                                                                                                                    |
| `runner-blocked`                                   | Delivery Kit's runner is blocked.                                                                                                                                                                                                                                                                                          |
| `session-archived`                                 | A warning: a start or restart without `ADDRESS` left out one that the user [archived](#archived-sessions).                                                                                                                                                                                                                 |
| `session-blocked`                                  | A session is blocked, or ended right after its launch. The message has the reason and the command that goes on.                                                                                                                                                                                                            |
| `session-not-connected`                            | A running Grok or Vibe session has no connection to the wake service, so no message wakes it: its window shows another conversation, a Grok window has several open, or the kit cannot wake the installed version. The message says what to do. As a refusal, with exit 3: `--task` or `--work` with such an installation. |
| `session-not-created`                              | An address got no new session.                                                                                                                                                                                                                                                                                             |
| `session-not-removed`                              | A [one-off session](#one-off-tasks) whose work is finished stopped, but was not removed. The message has the command that repeats it.                                                                                                                                                                                      |
| `session-not-woken`                                | A one-off session has its [work item](#one-off-sessions-for-work-items), but its wake failed. The same command wakes it.                                                                                                                                                                                                   |
| `settings-not-applied`                             | A live session runs without a [setting](configuration.md#settings-of-a-live-session).                                                                                                                                                                                                                                      |
| `task-not-sent`                                    | A session did not get its one-off task. The message says what to do.                                                                                                                                                                                                                                                       |
| `tmux-unavailable`                                 | tmux could not be inspected. As a warning of `check`: tmux is not on the `PATH`, and a session or a harness setting needs it.                                                                                                                                                                                              |
| `wakes-not-resumed`                                | Wakes stay paused, because another problem is left to fix first or the resume failed.                                                                                                                                                                                                                                      |
| `work-not-assigned`                                | A one-off session did not get its [work item](#one-off-sessions-for-work-items). The same command goes on.                                                                                                                                                                                                                 |
| `work-not-synced`                                  | The item of a one-off session is assigned, but [work sync](#work-sync) did not share it.                                                                                                                                                                                                                                   |
| `working-directory-missing`                        | A working directory is missing.                                                                                                                                                                                                                                                                                            |
| `working-directory-not-reached`                    | A Claude session launched in the root is not in its working directory.                                                                                                                                                                                                                                                     |
| `working-directory-unsupported`                    | Claude's `/cd` cannot name the directory: at most 200 characters, only letters, digits, `.`, `_`, `+`, `-` and `/`.                                                                                                                                                                                                        |

## Wakes

### wake pause

```text
coordination-kit wake pause
```

Waits for every wake in progress to finish, then pauses workspace wakes. The JSON is
`{"schema": 1, "paused": true}`. Messages are still stored while wakes are paused. The pause lasts until
[wake resume](#wake-resume), or until a [session start](#session-start) or [restart](#session-restart) verifies its sessions.

### wake resume

```text
coordination-kit wake resume
```

Resumes workspace wakes, then tries a wake for each role with a pending message, also a role with
a pending question. The JSON is
`{"schema": 2, "paused": false, "wakes": [{address, status, messagesPending?}]}`, the roles in name
order. `status` is a [wake status](messages.md#wake-notices), so a guarded wake shows as `refused`;
roles without a wake are left out. `messagesPending`, `{"command": "msg list", "count": N}`, is
present when the wake was not accepted and N messages to the role wait unread.

### wake next

```text
coordination-kit wake next --harness claude|grok|pi|pi-roam|vibe --conversation ID --client PID [--from ID]... [--hold-in DIR]...
```

What the [wake service](service.md) runs for a session; not for use by hand. It reads and prints the objects of a
[run](service.md#runs), and announces wakes by the rules in [announcing a wake](messages.md#announcing-a-wake). For `pi`,
`pi-roam`, `grok` and `vibe` it serves the session with that harness whose current conversation is `ID`, for `claude` also one that was
cleared from it. `PID` is the process that holds the connection. A noncanonical ID is a usage error.

`--hold-in`, an absolute path that need not exist, is for a session that starts outside its working directory; see
[held wakes](messages.md#held-wakes).

`--from`, for `pi` only, lists the conversations the same Pi process left by `/new` since it started, resumed or forked,
oldest first, also after a `/resume` of one of them. When no session has `ID` or left it, or `ID` is one that the session
with the latest of them left, that session moves to `ID` and appends the conversations it left to `clearedFrom`. Its connection file, when it has one, must name the same Pi process, else
`rebind-frontend-mismatch`; none of them registered is `rebind-source-mismatch`. Either goes to stderr, and the
connection waits for a join of `ID`. A session that moved to a new conversation gets its startup instructions, once.

The hook for `/clear` and `/resume` of a Claude session that `session start` launched runs it with the hook's own input
and the launch ID as `ID`. It then moves the session to the new conversation, or
[back to an earlier one](store.md#rebind-after-clear), and prints nothing.

The Pi extension also runs it itself after `/new`, with the `event` `model`. It then prints only the `model` and `effort`
that a new Pi session gets.

## Service

These commands concern the user's one [wake service](service.md), not a workspace. They run the copy of the kit that you
call, also in a folder whose workspace pins another.

### service show

```text
coordination-kit service show
```

Tells whether the service runs, its version, its protocols and those of this kit, and how many sessions are connected.
It retries for 3 seconds if the service is unreachable. The last attempt can finish after that interval.
It exits 1 if the service is [unreachable or incompatible](service.md#compatibility). The JSON is
`{"schema": 1, "socket", "state", "version", "protocols", "clientProtocols", "status"}`: `state` is `running`,
`incompatible` or `unreachable`, and `status` is `{pid, startedAt, subscriptions}` or null.

### service unit

```text
coordination-kit service unit
```

Prints a systemd user unit, or on macOS a launchd agent, that runs `service run` with this copy of the kit and this
Node, and restarts it when it ends. It installs nothing; see
[Run the wake service](../guides/getting-started.md#run-the-wake-service).

### service run

```text
coordination-kit service run
```

Runs the service in the foreground until SIGTERM or SIGINT, and logs to stderr. While another one runs it refuses with
`service-running`.

## Completion

### completion bash

```text
coordination-kit completion bash
```

Prints the script that completes `coordination-kit` in bash 3.2 or later, and writes no file.
[Complete commands in bash](../guides/getting-started.md#complete-commands-in-bash) installs it. The script holds no
command names, so an update of the kit needs no new one: on each Tab it runs `completion suggest` with the kit that is
typed. That copy answers itself, also where the workspace pins another version, so that Tab never runs code of the folder.

### completion suggest

```text
coordination-kit completion suggest [WORD...]
```

The script runs it as `completion suggest -- WORD...`, with the words before the cursor as typed, quotes included, of which the
last, possibly empty, is the one to complete. It prints one suggestion per line, each the whole word, or the line `<FILE>` where a file name goes, which
bash completes. One that ends with `/` or `:` goes on after it.

- Commands, options and fixed values are those of the help. The commands that the help lists as not run by hand are left out.
- Projects and addresses are those of every workspace that the user has used, wherever the command finds
  [the workspace of a project](#root). The first argument selects the workspace for the rest of the line.
- `WORK` is an open item: its ID in the project of the working directory, and `PROJECT:ID` in the others of the workspace.
  Another workspace gives `PROJECT:`, and its items once that is typed. `session start ADDRESS --work` takes only the items of
  that role. `work close` also takes the items whose work file is `done`, `cancelled` or `superseded` while their store
  record is not closed; without a store that it can read, only the open ones.
- Message IDs are those of open messages, and question IDs those of pending questions, of the workspace that the command uses, and outside one
  of every workspace.
- `--workspace`, also among the words, or `COORDINATION_KIT_WORKSPACE` limits all of them to that workspace.

It only reads: it records no delivery and no use of a workspace, asks neither the wake service nor a Git remote, and waits for
no lock. A workspace that it cannot read has no suggestions, without an error.

## Harnesses

### harness extension

```text
coordination-kit harness extension pi|pi-roam
```

Prints the absolute path of the file Pi loads as an extension (`pi`) or of the
packaged Pi Roam plugin folder (`pi-roam`). [Set up Pi Roam](../guides/run-sessions.md#set-up-pi-roam) installs that
plugin from its git source. A package without it is `extension-unavailable`.

## Messages

### msg send

```text
coordination-kit msg send --to ADDRESS [--harness HARNESS] [--from ADDRESS] [--key KEY] (--body TEXT | --body-file FILE) [--link KIND:ID]... [--fyi]
coordination-kit msg send --to PROJECT:WORK_ID [--from ADDRESS] [--key KEY] (--body TEXT | --body-file FILE) [--link KIND:ID]... [--fyi]
```

Stores a message for a role, an item or one session, then attempts its wake.
[Send a message](messages.md#send-a-message) gives who is offered it, sender verification,
[keys](messages.md#message-keys), the exit statuses and the refusal codes;
[messages to another workspace](messages.md#messages-to-another-workspace) covers an address of another one.

- `--to` takes one role, as [addresses](#addresses) define it, or `PROJECT:WORK_ID` for the role that
  owns the open item. `--to ADDRESS`
  with `--harness` takes the role's session on that harness, and is refused with `session-missing` when it has
  none. The message records `session` and `item`. [Send a message](messages.md#send-a-message)
  says which session gets a message to an item.
- The sender is the calling session's role, the operator at a plain shell, or the address `--from`
  names, which need not be configured or registered: a configured project's address must name one of its
  roles, `PROJECT` alone being its default role, and any other well-formed address except a reserved
  `coordination-kit` one is a declared sender label.
- `--body-file` reads the body [from a file](#text-from-a-file). `--link` values are
  `KIND:ID`, such as `work:ck-0017`; the kind ends at the first `:`. `--fyi` marks a message
  [for information only](messages.md#messages-for-information-only).

Prints the message ID and whether the message woke its recipient or waits for the next message
check. The JSON is `{schema, message, duplicate, wake}`.

### msg list

```text
coordination-kit msg list [--peek]
```

Takes the messages offered to the calling session in one transaction, including those a session
that no longer runs or has left had taken, closes those
[for information only](messages.md#messages-for-information-only), clears a wake that went to it and starts a new wake
failure streak for the role. `--peek` prints the same listing and takes nothing, so a later
`msg list` still offers them.

Prints the messages, or one line when there are none:

```text
1 message for dashboard/builder (claude)

Message 1 of 1
ID: 00000000-0000-4000-8000-000000000001
From: dashboard/reviewer (claude), verified
Reply: msg send --to dashboard/reviewer --harness claude --body TEXT
Sent: 2026-11-04T03:00:00.000Z
Item: dashboard:dash-0017
Links: pr:42, work:dashboard:dash-0017
Body:
    The whole body, each line indented by four spaces.

Other open messages of the role:
00000000-0000-4000-8000-000000000002 from release-runner, taken by dashboard/builder (codex)

Next, once handled: msg close 00000000-0000-4000-8000-000000000001
```

Only the listing itself has unindented lines, so a body cannot imitate another message. In a body,
CR, VT, FF, NEL, LS and PS become line breaks, and other control characters except the tab print as
`\xNN`, which looks the same as those four characters written in the body; `--format json` has the
exact body. `Item` is the item the message was sent to and `Links` its links. A message from a
registered session of this root reads `From: ADDRESS (HARNESS)`, followed
by `Reply: msg send --to ADDRESS --harness HARNESS --body TEXT`. A message from a session of another workspace
reads `From: ADDRESS (HARNESS) in PATH`, followed by the same reply, or by `Reply, with --workspace PATH: ...` when the address
does not find that workspace, also where it moved to. The reply to a session that is gone, or that the message does not record, goes to the role. One
from a [session without a role](messages.md#sessions-without-a-role) has no reply.

A message for information only is closed by the read, also when the output is then lost.
Until a [store prune](#store-prune), [msg history](#msg-history) still lists it and
[msg show](#msg-show) prints it with its body.

`--format json` prints `{schema, address, session, messages, others}`: `messages` are the
session's messages with their bodies, `others` the role's other open messages without bodies, each
with `takenBy`, the session that has it, or null. A message for information only has
`fyi: true`.

### msg show

```text
coordination-kit msg show ID
```

An unknown ID is `message-unknown`. Prints one message with its body and its latest `wake` (`outcome`,
`reason`, and `wake`, its ID) for any caller, a plain shell included, and records nothing.
The text shows the message as `msg list` does, with a `To` line, a `State` line that says who has it or how
its recipient gets it, and a `Wake` line with the latest outcome and reason once a wake was tried. A
message that was taken or closed has no `Wake` line for a refused or failed wake.

### msg close

```text
coordination-kit msg close ID...
```

Closes messages, taken or not, in one transaction that writes nothing if any of them fails; the
refusal of several messages names the one that failed as `id`, except an unknown message, whose
`reason` is its ID. An ID given twice counts once. Any session of the message's role, or the
operator, closes it (`recipient-mismatch`). Closing a closed message is a no-op, except that closing a
[one-off task](#one-off-tasks), again too, ends its session. When that cannot be scheduled, the message is still closed, and
a warning on stderr has the command to run.

Prints `Closed message ID to ADDRESS` or, for a repeat, `Already closed message ID to ADDRESS` per message. `--format json` prints
`{schema, message, duplicate}` for one message and `{schema, results}`, in input order, for several.

### msg history

```text
coordination-kit msg history [ADDRESS...] [--since DATE] [--limit N]
```

Prints message event metadata in order, without bodies: which session sent, took or closed each
message, or the role where no session is recorded. A [one-off session](#one-off-tasks) that ended shows as its address. In the JSON, `detail.bySession` is the session
that sent or closed it, and `detail.fromSession` one of another workspace. With addresses, it prints
only events touching the roles they name. The address of a project the configuration does not declare
selects the declared `--from` sender it names. `--since` takes a date or a timestamp with a
timezone, as [work list](#work-list) does. `--limit`, 1 to 999999 and 50 by default, keeps the
newest `N` events. The JSON is `{schema, events, omitted}`, where `omitted` counts the older events
the limit left out; the text's first line names that count.

## Questions

### question open

```text
coordination-kit question open [ID] (--text TEXT | --text-file FILE) [--work WORK] [--option LABEL]...
```

Records the session role's prompt before the prompt is shown. Choices are optional; when given
there are 1 to 8 (`options-invalid` otherwise). The question may have several lines (`text-invalid` when it is too long), and
[a file](#text-from-a-file) can give it. [Text limits](#text-limits) has the lengths.
The question records the asking session. `--work` names the item the answer's decision line belongs to, which must belong to the
session role's project (`work-project-mismatch`). Needs a session.

A pending question holds back no work item. When an item must wait for the answer, block it with
`work block WORK --reason TEXT` and clear it with `work unblock WORK` once the answer is recorded.

### question answer

```text
coordination-kit question answer ID [--work WORK] (--text TEXT | --text-file FILE)
```

Records the user's exact answer, one line, and closes the question. [`--text-file`](#text-from-a-file) keeps quotes and other
characters that the shell would change. An unknown ID is `question-unknown`. The work item defaults to the question's, and
a different one is `work-mismatch`. For a question without an item, `--work` must name one of the question role's project
(`work-project-mismatch`). An answer with a home-directory path, a UUID or this machine's host name is `text-not-public`,
because its decision line goes into a work file. When the operator or another
session records the answer, the session that asked gets it as a message. On success it attempts to wake each session
of the question's role that has messages offered to it. When an answer fails and the question is
still pending, the text says so.

The JSON is `{schema: 4, question, duplicate, decisionLine, wake}`. `decisionLine` is the
[decision line](work-files.md#decision-lines) for the answer's work file, which the command leaves
unchanged. When the work file in the main checkout of the question role's project has one line that
answers the question, that line is printed. Otherwise its number is one above the file's highest,
or `D<n>` when the answer has no work item, that file cannot be read or several of its lines answer
the question. Repeating the same answer prints it with `duplicate: true`; a different answer is
`question-closed`.

### question cancel

```text
coordination-kit question cancel ID --reason TEXT
```

Cancels a pending question and attempts to wake each session of its role that has messages offered to it.

### question list

```text
coordination-kit question list [ADDRESS...] [--state pending|answered|cancelled]
```

Lists the pending questions, or those in the `--state` given, in opening order, each answered one with its answer. With
addresses, it lists only those of the projects and roles named. The JSON is `{schema: 4, questions: [{id, address, session, state, ...}]}`, with `address`
and `session` as in [status](#status).

## Instructions

The texts that tell an agent how to work. Both commands run in any directory and without a session.

### instructions list

```text
coordination-kit instructions list
```

Prints each name with one line. The JSON is `{schema, instructions: [{name, summary}]}`.

### instructions show

```text
coordination-kit instructions show use|setup|work|status|review
```

Prints one text. It reads nothing. The
JSON is `{schema, instructions}`, with the same text. Another name is a usage error. `setup` names the release
of the copy that was called, so read it with the release to install:

```sh
npx --yes --ignore-scripts RELEASE_URL instructions show setup
```

| `NAME`   | Tells                                                                           |
| -------- | ------------------------------------------------------------------------------- |
| `use`    | How an agent without a role sends messages, sees the status and runs sessions   |
| `setup`  | How to set up the kit, add to a workspace and upgrade the kit                   |
| `work`   | The rules for work in a role, which [`session join`](#session-join) also prints |
| `status` | How to report the [`status`](#status) to the user                               |
| `review` | How to review a change, with or without a work item                             |

## Work

A work item is described by its work file on the project's default branch (see
[work files](work-files.md)), which [work new](#work-new) writes. For an item that needs a
[pull request](work-files.md#pull-requests) it is the one on the item's own branch until the merge. An absent work file is
`work-file-missing`, whose `reason` says when the [summaries](#summaries) on that branch cover the
item; one that is not a regular file, lacks valid front matter or names another ID,
or that Git cannot read, is `work-file-invalid`, whose `reason` names the cause. `workFile.branch` in the JSON is the branch whose
file counts. Writes accept a
session of the item's owner role or the operator (`owner-mismatch`). Each write names the
item, what happened to it and the next command, and says when it changed nothing. Its JSON has
`duplicate`, the item's store `record` and `next`, the next command for the caller or null.

An item is assigned to at most one session, and a session may hold several items. The assignment
belongs to the session while it runs: an item whose session does not run, or has left, is free for
another session of the role to take. Nothing is written when a session stops. A blocked item keeps
its session. Assignments stay in this store; [work sync](#work-sync) does not share them. `work new` of an item
that needs a pull request creates the item's branch and worktree. No other command creates, resets or deletes one.

### Sync after a transition

`work new`, `take`, `drop`, `block`, `unblock` and `close` add `sync` to their JSON, and their text says when it is not `synced`. It is null when the project does not set [`workSync`](configuration.md#projects-and-roles); the
command then never runs a sync. Otherwise the command runs [work sync](#work-sync) after it records
its change, and `sync` reports the result. A failed sync never undoes the recorded change. [`work take`](#work-take)
fetches before it records its change instead of after it.

| `sync.status` | Meaning                                                                                              | Exit              |
| ------------- | ---------------------------------------------------------------------------------------------------- | ----------------- |
| `synced`      | The fields of the [work sync](#work-sync) JSON without `schema`.                                     | The command's own |
| `problems`    | The same fields, with conflicting or invalid items.                                                  | 1                 |
| `pending`     | `{code, reason}`: a [transient failure](#sync-failures). The next transition or `work sync` retries. | The command's own |
| `refused`     | `{code, reason}`: any other failure, which a retry repeats.                                          | 1                 |

### work list

```text
coordination-kit work list [PROJECT...] [--match TEXT] [--state open|closed]
coordination-kit work list [PROJECT...] [--match TEXT] --state closed --since DATE
```

Lists the open work of every project, or of the projects named. An unknown one is `project-unknown`. `projects`, `items` and `complete` cover only the listed projects, in both
formats. In the JSON each item has its `project`, `id`, `title`, `owner`, [`milestone`](#milestones), `blocked`, `closedAt` and:

- `assignee`: `{session, running}` or null, where `running` is null when it cannot be told.
- `started`: true once a session first took the item. `startedBy` is the [author](store.md#work-records) of that start or null.
- `plan`: where the [plan](work-files.md#plans) of an open item stands, `missing`, `written` (not approved) or `approved`.
  It is null for an item that needs none or is closed.
- `review`: where its [review](work-files.md#reviews) stands, `missing`, `changes-required`, `outdated` (the item's branch
  or the default branch has other content than the reviewed one, or Git cannot compare them) or `passed`. It is null for an
  item that needs none or is closed, or when the store cannot be read.
- `pr`: `required` for an open item that needs a [pull request](work-files.md#pull-requests), else null. Only
  [`status`](#status) asks GitHub about it.
- `commit`: the released commit that [work close](#work-close) recorded for a done item, else null.

An open item is a work file on the default branch, or on the item's own branch before the merge of its pull request, joined with
its [store work record](store.md), whose milestone is not `done`, `cancelled` or
`superseded`. A store record of a configured project without a work file keeps its item, unless the
[summaries](#summaries) on the default branch cover it. Of a project that is not configured, as after
[project remove](#project-remove), only the started, unfinished records are listed. The JSON is
`{schema, status, match: null, query: null, items, projects, store, complete, warnings}`, where the warning `work-file-invalid` names an item
whose own branch Git cannot read, or whose work file there is not valid. The list shows such an item only when the default branch has it too. The next two selections have `warnings` too.

`--match TEXT` lists the items whose ID or title matches it, open or closed unless `--state` says which: an exact ID first,
then a normalized title, then all query tokens. The JSON is `{schema, status, match, query, items, projects,
store, complete}`, where `status` is `listed`, `match`, `ambiguous`, `no-match` or `unavailable`.

`--state closed` lists the closed items, newest first. `closedAt` is the time the store recorded
the close; an item closed only in its work file has none and lists last. With `--since`, only
items the store closed at or after that time list. `--since` takes a date, read as midnight UTC,
or a timestamp with a timezone, such as `2026-12-17` or `2026-12-17T09:00-05:00`; a time without a
timezone is a usage error. The JSON is `{schema, status, since, items, projects, store,
complete}`, with `since` normalized to UTC (null without `--since`), and with `--match` also `match` and `query`.
`--since` needs `--state closed`.

The text is a count, then one line per item with its project,
ID, milestone, `blocked`, whether it needs a plan or the plan waits for approval, whether it needs a review (also when `outdated`) or the review requires changes, `needs a PR`, assignee (marked `stopped` when it does not run), the person who started an open item when that is
[someone else](#work-show), and title, and a closing
line when a project or the store could not be read.

`projects` lists each project as `{project, name, path, checkout, roles, status, reason, main}`,
where `main` is the default branch's commit. Several projects may share a checkout. The command reads the
local [default branch](configuration.md#remote-and-default-branch) and applicable item branches without
fetching. It checks Git history for open items with a passing required review to see if the pass still applies. The command writes nothing, exits 1 with `status-incomplete` when the store or a
project is unavailable, or, after the output, refuses with the store's own code when a retry cannot
clear it, as [status](#status) does.

#### Milestones

A work-file item takes the first milestone that applies:

1. The store's close: `done`, `superseded` or `cancelled`.
2. `superseded`: front matter `superseded`, or an active work file on the default branch names it in
   `supersedes`.
3. `cancelled` or `done`: the front-matter status.
4. `in-progress`: a session took it.
5. `approved`, then `proposed` for `proposed` or any other value.

An open item is `blocked` when its store record has an open block.

### work show

```text
coordination-kit work show WORK
```

The JSON is `{schema, project, id, owner, workFile, record, assignee, previous, branch, worktree, plan, review, pr}`:
the item's owner, its work file's `{branch, path, status, title}` and its store record, null without one.
The record is `{repository, id, owner, state, parent, children, startedAt, startedBy,
finishedAt, finishedStatus, successors, block, commit, updatedAt}`. A store record whose
work file is no longer on the default branch prints with `workFile: null`; without a record, that
item is `work-file-missing`.

`startedBy` is the [author](store.md#work-records) of the start, `{name, email}` with at least one of them, or null. In a
project that sets [`workSync`](configuration.md#projects-and-roles), the text names that person when it is someone else
than Git's configured user in the checkout, with the email only for a person without a name or beside another person of
that name. Two authors are one person when their emails are equal, ignoring case, or, unless both have an email, when
their names are.

- `assignee`: `{session, harness, conversation, takenAt, running}`, or null when no session has the
  item. `conversation` is the session's present one, or the one that took the item once the item is finished or the
  session left. `running` is null when it cannot be told; for `work take` by the assignee itself it is true.
- `previous`: the sessions that had the item, oldest first, as `{session, harness, conversation,
takenAt, droppedAt}`. Harness and conversation identify a session, since a name can be reused.
- `branch`: the item's branch, named after its ID, in the project's checkout, or null when it does not
  exist.
- `worktree`: `{path, dirty}` for the worktree on that branch, or null, also when Git lists a
  worktree whose folder is gone; `dirty` is whether it has uncommitted changes.
- `plan`: as in [work list](#work-list), also for a `done` item that is not closed.
- `review`: as in [work list](#work-list), also for a `done` item that is not closed. The record's `review` holds the latest
  review, also of an item that needs none. The text lists the findings to fix.
- `pr`: the commands for the [pull request](work-files.md#pull-requests) that the item needs, as `{base, open, ready}`, or null.
  `base` is the default branch and `ready` marks the draft as ready. `open` has the push of the branch and the command
  that opens the draft, only the second once the remote has the branch, and nothing while the branch has no commit of its own.

### work history

```text
coordination-kit work history WORK
```

Prints a work item's store events in order, also once its work file is deleted. An event with an
[author](store.md#work-records) names them after its role, and in the JSON as `payload.author`. An item with neither a
work file nor a store record is `work-file-missing`.

### work new

```text
coordination-kit work new [WORK] --title TEXT (--scope TEXT | --scope-file FILE) [--role ROLE] [--approved TEXT] [--plan] [--review] [--pr]
```

Writes [`docs/work/<id>.md`](work-files.md#new-items) under the project's path. Commit the file on the
branch in the output before running `work take`. The kit writes no other project file and commits nothing.

- By default, commit to the project's default branch. The file goes in the caller's worktree if it belongs
  to the project's checkout, otherwise in the primary checkout.
- With `--pr` or a project that requires [pull requests](work-files.md#pull-requests), the command creates
  branch `WORK_ID` from the default branch and writes the file in the new worktree `.worktrees/WORK_ID`.
  A project without a GitHub remote gives `project-forge-unconfigured`. If the write fails, the kit removes the worktree
  and branch. If it can't remove them safely, `work-file-unwritten` names what remains.

`--scope` is one line. A scope from [`--scope-file`](#text-from-a-file) can have paragraphs and lists, but no line that
is `#` or `##` alone or starts with one of them and a space, also in a code block, because the kit takes such a line for a new section (`scope-invalid`).
[Text limits](#text-limits) has the lengths.

The file starts with `status: proposed`. `--approved TEXT` sets `status: approved` and `approved: TEXT`,
for example `--approved "user, 2026-12-18"`. `--role` names a role of the project and defaults to its
default role. An unknown role gives `project-owner-unconfigured`.

`--plan` requires an approved [plan](work-files.md#plans) before implementation. `--review` requires
a passing [review](work-files.md#reviews) to close as done. The file includes each requirement set by the
project even if you omit its flag. A required review without a configured [harness](configuration.md#review)
gives `config-invalid`.

`WORK` is `[PROJECT:]PREFIX-NNNN`. Omit it or supply just `PROJECT:` for the next free ID. The kit keeps
the prefix of the project's highest numbered item and increments its number. It counts work files on
the default branch and applicable item branches, in the checkout and in the caller's worktree, plus
store records and [summarized items](#summaries). The first ID uses the project's
[`short`](configuration.md#projects-and-roles) name without dashes, underscores or leading digits,
or `work` if nothing remains.

IDs must be unique across projects in a checkout because they also name branches and worktrees.
Automatic selection skips IDs used by other projects or local branches.

- `work-file-exists` means the ID already has a work file on the default branch or an applicable item
  branch. An uncommitted file in the primary checkout or the caller's worktree also reserves the ID.
- `work-exists` means the store or summaries already record the ID, another project in this checkout
  uses it or a local branch has that name. You may explicitly reuse a branch name from its own worktree
  for an item that doesn't require a pull request.
- `summary-index-invalid` means the summary index on the default branch is invalid.

The JSON is `{schema, project, id, branch, path, status, next, sync}`. Run `next` (`work take PROJECT:WORK_ID`)
after committing the file on `branch`.

A title, scope or approval that holds a home-directory path, a UUID or this machine's host name is
`text-not-public`, because [check](#check) rejects it in a work file. Name an approval by person and
date, not by message ID.

### work take

```text
coordination-kit work take WORK [--parent WORK] [--harness HARNESS] [--reassign]
```

Assigns an open item, one whose work file is `proposed` or `approved` (`work-not-open`), to the
calling session. The first take starts the item and approves a proposed one. Taking an item the
session already has writes nothing. `--parent` links
a parent item in a configured project. Its [work file](#work) must be committed (`parent-missing`).
The item itself or a malformed reference gives `parent-invalid`, and a different parent gives `parent-conflict`.

An item another session has is `work-taken`, whose `reason` names that session, while that session
runs, and `work-assignee-unknown` when that cannot be told. An item whose session does not run is
taken over, and the session that has an item may give it away with `--harness`. `--reassign` takes
it in every case. The session that had it moves to `previous`, and the next `session join` of that session lists the item under `lost`.

`--harness HARNESS` assigns the item to the session of the owner role on that harness, for the operator, a
session of that role or one of the [coordinator](configuration.md#coordinator) (`caller-unauthorized`). A session given an item by
another caller gets one message about it, which `notice` names as `{id, recipient, session}`. A role
without such a session is `session-missing`. A session of another role that takes the item is `owner-mismatch`, and so is a [one-off session](#one-off-sessions-for-work-items)
that takes any item but its own. The operator needs `--harness` only when the role has several sessions (`harness-required`).

In a project that sets [`workSync`](configuration.md#projects-and-roles), it first imports the published work, so an item
that another clone started keeps that start and its parent, and one that another clone closed is `work-finished`. A
failure to do so never stops the take: it is then the result in [`sync`](#sync-after-a-transition).

Prints the [work show](#work-show) fields and `warnings`, a list of `{code, message}`, which do not change the exit code:

- `work-started-elsewhere`: another person started the item. It adds `start`, as `{at, author, role}`. When a start
  cannot be compared, because it or this checkout has no author, only one from another clone counts, and a start
  without an author has `author: null`.
- `work-published-unchecked`: the published work could not be read, so someone else may have started the item.

`next` is the first of these that applies:

1. The `git push` of the item's branch, when the item needs a [pull request](work-files.md#pull-requests), the branch has a
   commit of its own and the remote lacks it. The text adds the `gh pr create --draft` command, and then another `work take`
   prints the next step.
2. The `question open` command that asks the user to approve the [plan](work-files.md#plans), while that is not approved. Run
   it once the plan is committed. The text lists the steps to take before the building. For an item that needs a pull request
   this comes after the worktree, because its plan is written there.
3. The `git worktree add` command that creates `.worktrees/WORK_ID` on branch `WORK_ID` in the project's checkout, when no
   worktree has that branch. `git worktree prune` precedes it when Git lists one whose folder is gone. For a pull request, a
   fast-forward brings a local branch that is behind the remote one up to it.
4. `work take PROJECT:WORK_ID` again, for a pull request whose branch has no commit yet.
5. `work review PROJECT:WORK_ID`, while the item needs a [review](work-files.md#reviews) that has not passed, which the text
   also says.
6. `work close PROJECT:WORK_ID`, to run once the default branch with `status: done` is pushed. For a pull request the text
   says what comes before it, with the command that marks the draft as ready.

An item that needs a pull request, in a project without a GitHub remote, is `project-forge-unconfigured`.

### work drop

```text
coordination-kit work drop WORK
```

Gives up the item: it keeps its history and state and has no session. Only the session that has it,
or the operator, may (`work-taken` otherwise). A [one-off session](#one-off-sessions-for-work-items) that had it ends. An item that no session has writes nothing. `next` is
null.

### work block

```text
coordination-kit work block WORK --reason TEXT [--owner ADDRESS]
```

Records the item blocked with a reason and, optionally, the address of the role that can clear it
(`owner-unknown` otherwise), which gets a notice; `PROJECT` alone is the project's default role. The item keeps its session. `next` is
`work unblock PROJECT:WORK_ID`.

### work unblock

```text
coordination-kit work unblock WORK
```

Clears the item's open block. `next` is `work take PROJECT:WORK_ID` for an item that no session ever
took or whose [plan](work-files.md#plans) is not approved, else `work close PROJECT:WORK_ID`, or `work review PROJECT:WORK_ID` while the item
needs a [review](work-files.md#reviews) that has not passed. It is also `work take` for an item whose [pull request](work-files.md#pull-requests) cannot be
open yet. The JSON adds `pr`, as in [work show](#work-show).

### work review

```text
coordination-kit work review WORK
```

A fresh Claude or Codex process, or one model call of a Pi Roam server, checks the committed change
against the scope in the [work file](#work). The project's [review settings](configuration.md#review) select the reviewer. The store records its verdict
and findings. You can review any item, even when a [review](work-files.md#reviews) is optional.

Run the command from any project worktree. A review can take several minutes. Ctrl-C or the 15-minute
timeout stops the review and all processes it started. On Pi Roam it cancels the model call.

The diff excludes the item's work file.

- Before `done`, the diff starts at the merge base of `WORK_ID` and the default branch.
  An empty diff gives `review-diff-empty`. Merge the whole change after review. Anything merged earlier
  falls outside the diff and needs a separate item.
- After `done`, the diff starts just before the commit that added the work file. Branch `WORK_ID`
  must contain the `done` commit. If the branch has merged or disappeared, the diff ends at the
  tip of the default branch and includes any intervening changes.

The reviewer checks the change against any approved [plan](work-files.md#plans). If a required plan
lacks approval, the command returns `work-plan-unapproved`.

- Normally the default branch supplies the scope and plan approval. The reviewer also sees the branch's
  work file if it differs. Only decisions there that name the user or an answered question count.
- For a pending [pull request](work-files.md#pull-requests), the item's branch supplies the scope and
  plan approval. The reviewer sees changes to the work file since its first commit. A change in scope
  or an approved plan needs a decision naming the user or an answered question. A small deviation
  from the plan only needs a recorded decision.

The reviewer gets the diff, previous findings and [prompt](configuration.md#review) in an empty directory
with no shell, web search or session identity. It cannot write to the checkout. On Pi Roam it has no tool but
the form of the report and gets no instructions or skills of the user. The server lists it as the session
`Coordination Kit review UUID` until it ends, and then removes it. The kit delimits the diff with a random marker and accepts only the harness's structured report.

Exits 0 when the review passes and 1 when it requires changes, which is when a finding is `blocking`. The JSON is
`{schema, project, id, base, head, verdict, findings, next, pr, workFile}`, with `pr` as in [work show](#work-show), `verdict` `pass` or `changes-required`, and each
finding's `id`, `severity`, `location`, `condition`, `expected` and `actual`. After a review that requires changes, commit
the fixes on branch `WORK_ID` and run it again, also for an item that already landed.

These refusals record nothing:

| Code                     | Meaning                                                                                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `config-invalid`         | Neither the project nor the user names a `harness` for reviews.                                                                              |
| `work-plan-unapproved`   | The item needs a plan, which is missing or not approved. `reason` names the next step.                                                       |
| `review-failed`          | The reviewer failed, took too long or gave no valid report. `reason` gives the cause and, for Pi Roam, the commands that fix it.             |
| `review-diff-empty`      | No change is committed, or only the work file.                                                                                               |
| `review-diff-too-large`  | The diff has more than 250,000 characters.                                                                                                   |
| `review-branch-diverged` | The item is `done`, and branch `WORK_ID` goes on without the commit that says so. Rebase it, or delete it once it landed.                    |
| `review-branch-behind`   | The remote branch of an item that needs a pull request has commits that the local one lacks. `work take` prints the command that updates it. |
| `review-history-shallow` | The clone lacks the history before the item landed. Run `git fetch --unshallow`, then retry.                                                 |
| `review-prompt-invalid`  | The file that `prompt` names is missing or empty.                                                                                            |

### work close

```text
coordination-kit work close WORK [--ci-timeout DURATION] [--unreviewed REASON]
```

Closes an item according to its committed work file on the
[default branch](configuration.md#remote-and-default-branch), with the branch exception below.
Any other status gives `work-not-done`.

- `done`: once the item is released, as below. The close records the released commit, which
  [work list](#work-list) and [work show](#work-show) report as `commit`.
- `superseded`: when a successor on that branch names it (`successor-missing` otherwise).
- `cancelled`: at once.

For a required pull request, a `superseded` or `cancelled` item can close from its own branch if the
default branch has no work file for it. Otherwise merge the status change first.

A `done` item missing required [plan](work-files.md#plans) approval gives `work-plan-unapproved`.
Its `reason` names the next step. A successful close ends the item's
[one-off session](#one-off-sessions-for-work-items).

An item is released when all of these hold:

1. A commit on the default branch set the work file to `done` (`work-merge-unobserved` otherwise).
   The newest one is the released commit, or for an item that needs a review the one that it covers, as below.
2. The remote's default branch has that commit (`work-not-pushed` otherwise). A checkout without a
   remote skips this.
3. Every [CI](configuration.md#ci) run on that commit passed. GitHub's check runs and commit statuses
   count, and the latest run of each name decides. A check run passes with `success` or `skipped`,
   and a status with `success`. A remote that names no forge has nothing to wait for.

For a required [pull request](work-files.md#pull-requests), the kit asks GitHub for the newest 20 pull
requests from branch `WORK_ID` into the default branch of the same repository, with the last 100 commits
of each. It checks local Git history to verify that a merge brought in the commit from step 1.
If the review covers a different released commit, the kit checks that commit too. GitHub merges,
squashes and rebases all count.

- `work-not-done` means the merge is pending or missing locally. The `reason` tells you what remains
  or when to pull the default branch.
- `pull-request-required` means no qualifying merge brought in the commit. A direct push doesn't count
  even if GitHub marks the pull request as merged.
- `forge-request-failed` or `forge-cli-unavailable` means the kit couldn't verify the merge with GitHub.
  The item stays open.

A `done` item that needs a [review](work-files.md#reviews) also needs a pass of [work review](#work-review)
that covers its release, else it is `review-required`, whose `reason` names the command to run. The latest review covers it
when both of these hold, before and after the CI wait:

1. Branch `WORK_ID`, if it exists, has nothing that was not reviewed: the reviewed commit contains it, only the item's
   work file changed since, or it changes the same files to the same content.
2. The default branch has a commit, not before the `done` one, with the reviewed content of every file that a commit of
   the reviewed change touches, deletions and modes included. The first one is the released commit.

- A squash, a rebase and a merge on the forge keep the pass. When another item changed one of the same files between the
  review and the landing, the item needs a new review.
- After a local rebase that landed by fast-forward, or a rebase of a fix to a `done` item, delete the branch or review
  the item again.
- An item that lands in the first commit of a repository is not reviewed, as nothing comes before it.
- Not seen, once branch `WORK_ID` is deleted: an additional commit that landed and touches other files.
- `--unreviewed REASON` closes the item without that pass, as when the reviewer is unavailable or wrong. Only the user may
  give it, in a plain shell (`caller-unauthorized`). [work history](#work-history) shows the reason.

While a run is still running, the command reads the forge every 30 seconds for up to `--ci-timeout`,
a [duration](#durations): `30m` by default, at most `24h`, and `0` reads once.

- The command waits for a run in progress even if another run was cancelled.
- When the released commit did not pass, as when a push of several commits ran CI only on its last one, a
  newer push cancelled its runs or a run failed, the first of the next 20 commits on the remote's
  default branch that passed or still runs decides. The commits of a branch that was merged into it do not count, only
  the merge. A Git failure listing those commits is the
  transient `project-git-failed`.
- When runs failed or were cancelled and no later commit decides, the item stays open until the runs are
  rerun or a later commit passes.
- When none of them has runs, the item stays pending until 120 seconds of the wait have passed, so
  the forge can register its runs, and then passes. With `--ci-timeout 0` it passes at once, and with
  a timeout under `2m` it stays pending.
- Three failed forge reads in a row, or a failed one at the end of the wait, are the transient
  `forge-request-failed`, whose `reason` says to check that `gh` is logged in and can read the
  repository.

When a run failed or was cancelled without a deciding later commit, or still runs at the end of the
wait, the item stays open and the command exits 1. In the JSON, `commit` is then the released
commit, `ci` is `{sha, state, runs}` with the commit whose runs were read, `failed`, `cancelled` or
`pending`, and each run's `name` and `state`, and `next` repeats the command.

After the wait, the command rereads the work file. If the status, plan state, review or pull request
requirement, or commit that set `done` changed, it returns the transient `work-local-changed`.
Retry to use the latest local state. The command doesn't fetch the default branch.

If `work take --parent` named a parent that is still open, its owner gets a message identified by `notice`.

`next` suggests a Git command to remove the worktree and branch. The kit never runs it.
Git normally refuses to remove uncommitted changes or delete an unmerged branch. For a required pull
request whose merged head matches the branch tip, the command uses `-D` so deletion works after a squash
or rebase. `next` is null if the branch is missing, the primary checkout uses it or the item closed
from its own branch and those commits may exist nowhere else.

### work sync

```text
coordination-kit work sync [PROJECT] [--resolve ID=local|published]...
```

Exchanges a project's work journal through its checkout's only
[remote](configuration.md#remote-and-default-branch) on its
[journal branch](work-files.md#journal-branch). `PROJECT` defaults to the project holding the working
directory, else the only project (`work-project-required`). The project must set
[`workSync`](configuration.md#projects-and-roles) to `true`; otherwise sync refuses with
`work-sync-disabled`, whose `reason` names the project and the option, before any Git work. See
[share work through Git](../guides/operations.md#share-work-through-git).

The JSON is `{schema, repository, items, tip, newJournal, conflicts, invalid, resolved}`:

- `newJournal` is `{previousTip}` when the sync started or followed a [fresh branch](#fresh-journal-branch),
  else null, as on a first sync.
- `conflicts` lists the items in [conflict](#sync-conflicts), each of which `--resolve` settles.
- `resolved` lists the items `--resolve` settled.
- `invalid` lists `{id, code, message}` for each other item left unsynced, which `--resolve` does
  not settle: a work file that breaks `check`'s field rules (the rule's code, such as
  `field-invalid` for a `role` that names no role of the project) or that cannot be read
  (`work-file-invalid`), a work file whose owner or status differs from the journal
  (`work-file-mismatch`), and an item that depends on one of these or on a conflict
  (`work-parent-conflict`). Such an item imports nothing and is not published.

`conflicts` and `invalid` exit 1 when nonempty; the other items synced.

Sync skips items without a committed [work file](#work) and leaves published entries intact.
To import an item in another clone, pull the default branch or fetch the item's branch for a pending
[pull request](work-files.md#pull-requests). Published items that break the current journal rules,
such as those with invalid work IDs, stay published and don't participate in sync.

#### Sync conflicts

Entries match by store key: an item has one start and one close and only the first `ready` of an earlier version,
and its other entries match by content, the author included. An item is in conflict when:

- each side added entries the other lacks since this clone last synced;
- the sides hold a different start or close, and this clone has not yet synced the published one; or
- the published item dropped an entry this clone saw published.

A conflicting item keeps its local form, which is not published, and imports nothing. It stays in
`conflicts` on every sync until `--resolve ID=local|published`, repeatable, settles it:

- `local` publishes the local form in place of the published one. Another clone that saw the
  published form then reports the item as a conflict.
- `published` imports the published entries the local item lacks, appended as new local entries;
  a start or close the store already holds stays. The local entries the published item lacks
  stay and are published with it, unless the published item is closed: then they stay local, because
  nothing may follow a close.

`--resolve` names only items the cursor holds as conflicts; any other ID refuses with
`work-resolve-unneeded`, whose `reason` names it, before any Git work. A resolved item stays held
until the sync that applies it publishes: a sync that fails after applying it reports the item as
a conflict again, and the next `--resolve` applies it again. The resolution applies only if the item's committed work file matches.

#### Fresh journal branch

The clone's cursor, `.coordination-kit/work-sync-<hash>.json`, records the tip it last saw and, as
`conflicts`, the items that stay conflicts until resolved. A tip this clone no longer holds, even
after the fetch, counts as no tip: the sync runs as a first sync.

When the cursor records a tip and the branch was deleted or renamed since, the sync starts a fresh
branch from the local items. Its root commit records the previous tip in a
`Coordination-Kit-Previous-Tip: <sha>` trailer. Another clone whose cursor has that tip, or an
earlier one that it contains, follows the fresh branch and publishes its local items on it. A clone at an
earlier tip that does not hold the recorded one refuses with `work-journal-diverged`. The old
journal still says which published entries that clone saw.

#### Sync failures

A retry clears these transient failures, which exit 1:

- `work-remote-unreachable`: a fetch or push could not reach the remote, such as an unresolvable
  host, a refused, reset, closed or timed-out connection, an unreachable network, an HTTP 5xx
  response or a transfer cut short.
- `work-push-unconfirmed`: the branch kept moving through three attempts to fetch, reconcile and push.
- `work-sync-busy` and `journal-busy`: another process holds the workspace's sync lock or the store.
- `work-local-changed`: another command recorded work while the sync ran.

These need handling and exit 3:

- `work-remote-denied`: the remote refused the credentials or access.
- `work-git-failed`: any other Git failure.
- `work-journal-diverged`: the branch no longer contains the cursor's tip and is no
  [fresh branch](#fresh-journal-branch) that follows it.
- `work-journal-history-lost`: the published journal dropped an item this clone saw published.
- `work-journal-tree-invalid`, `work-journal-item-invalid` and `work-journal-tip-invalid`: the
  published journal holds a file that is no journal item, or its tip is no commit ID.
- `work-journal-invalid`: an item breaks the journal's rules. The `reason` names where it was read
  (the local store or the merged journal), the item and the rule.
- `work-dependency-cycle`: an item is its own parent through the parents of its project. The `reason` names an item of the cycle.
- `work-cursor-invalid`: the cursor file is not one of this project.

The `reason` of a Git failure names the Git command and Git's first `fatal:` or `error:` line,
without credentials in a URL.

## Summaries

A few [topic summaries](work-files.md#summaries), written by an agent, replace old closed work
files. See [summarize old work](../guides/operations.md#summarize-old-work) for the steps. `PROJECT`
defaults to the project holding the working directory, else the only project (`work-project-required`). Both
commands read the summaries of the caller's Git worktree when it belongs to the project's checkout, else
of the checkout, so run them in the same worktree; `directory` in the JSON is the project's directory
there.

### summary start

```text
coordination-kit summary start [PROJECT] (--before DATE | --limit N)
```

Lists the closed work files of the default branch that closed first, tells the agent how to
summarize them, and writes their IDs to `covers` of the index. An item closed when the newest commit
that set its present `status` was made. Until [summary close](#summary-close) deletes the covered
files, every `summary start` resumes with the same ones. To drop a file from the run, remove its ID
from `covers`; delete the index when no ID is left.

- `--before` takes a date or a timestamp with a timezone and selects what closed before it. A file
  whose closing Git does not show, `closedAt` null, is selected only by `--limit`.
- `--limit` takes a count, such as `50`, of the files that closed first.
- One run takes at most 80 KB of work files, or one larger file, so an agent can read them all. After
  `summary close`, run the `summary start` that it prints for the rest; one commit can hold all runs.
- An item the store still tracks waits for its [work close](#work-close), and so does a work file
  that supersedes one, because that close needs it. `waiting` lists both.
- The JSON is `{schema, project, bytes, directory, docs, firstClosedAt, instructions, limits, postponed,
remaining, resumed, summaries, summaryBytes, waiting, warnings}`.
  - `docs` lists `{id, path, title, closedAt, namedBy, supersededBy}` in closing order.
    `namedBy` holds the work files that name it and closed later or are open, and `supersededBy`
    those whose `supersedes` does.
  - `firstClosedAt` is when the first of the listed and `remaining` files closed, or null.
  - `postponed` counts the selected files left for the next run. It is null when the run resumes,
    because the selection is not recorded.
  - `limits` holds the project's [size limits](configuration.md#projects-and-roles). `summaryBytes` is the
    size of the present summaries without the index, which counts towards `maxTotalKB`.
  - `instructions` is what the text prints last, under `For agents:`, and null when nothing is
    selected.
  - `warnings` names each limit that is [close](work-files.md#summaries) or exceeded, and a
    `docs/README.md` that does not link the index.
- `summary-index-invalid` refuses an index without a valid `covers`, and `work-file-missing` a
  selected file that the worktree lacks: merge the default branch there first.

### summary close

```text
coordination-kit summary close [PROJECT] [--uncited IDS]
```

While covered work files exist, it first writes the index from the titles and `read-when` lines. It
then checks the summaries and, without a problem:

- replaces each link to a covered work file with a link to the summary that cites its ID, else with
  the ID, or in a link definition with a link to the index. A link text that is only the ID gains the
  title of the summary. A URL stays when it is not of the repository of the project's
  [only remote](configuration.md#remote-and-default-branch), or is of another revision than the default branch. With several
  remotes, as in a fork with the original as `upstream`, every URL stays;
- deletes the covered work files from the worktree.

It does not commit. Commit the summaries and the deletions together once the user has read the
summaries; Git can restore the files. The store keeps its records of the items, but [work
list](#work-list) leaves them out once the default branch has the summaries without the work files.
Links from other repositories stay.

Each covered ID must be cited in a summary. `--uncited` confirms the others, as IDs and ranges such
as `"ck-0001 to ck-0004, ck-0009"`: nothing in them holds that no document states.

The text names the deleted IDs. The JSON is `{schema, project, directory, deleted, problems, relinked,
warnings}`, with the deleted IDs as `deleted` and the files with replaced links as `relinked`. With
any problem it deletes nothing and exits 1. The problems are those [check](work-files.md#check)
reports for summaries, and:

| Code                     | Problem                                                                                                                                                    |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `summarized-dropped`     | The index lacks IDs that it covers on the default branch.                                                                                                  |
| `summarized-open`        | A covered item whose work file is on the default branch is not closed there or in the store.                                                               |
| `summarized-uncited`     | No summary cites a covered ID, and `--uncited` does not name it.                                                                                           |
| `summarized-uncommitted` | A covered work file differs from the default branch, so Git would not keep its text. Whitespace and the links that an earlier close replaced do not count. |

## Store

### store verify

```text
coordination-kit store verify
```

Verifies the event hash chain and writes nothing. Prints the event count and the head sequence. The
JSON is `{schema, events, head, verified}`, where `head` is the last `{seq, hash}`.

### store prune

```text
coordination-kit store prune [--before DATE]
```

Removes the events that no longer carry live state. Under the writer lock it writes the others into
a fresh journal, swaps it in with a rename and deletes the old one. See
[prune the store](../guides/operations.md#prune-the-store) for what stays.

- `--before` takes a date or a timestamp with a timezone, as [work list](#work-list) takes
  `--since`. Only what ended before it goes: a message by its close, finished work by its finish, a
  wake by its attempt and an earlier session by its start.
- The JSON is `{schema: 1, events: {before, after}, head}`. `head` is the new journal's last
  `{seq, hash}`.

A store open in another process reads the new journal on its next read. An interrupted prune leaves
the old or the new journal whole, and the next write finishes or discards the swap.
