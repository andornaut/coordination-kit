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
`flock`, tmux for the [sessions it runs](#run-sessions), and `gh` for the optional CI wait of
[work close](#work-close).

| Command                                                                                                 | Does                                                               |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [`init`](#init)                                                                                         | Sets up a workspace, refreshes its files or upgrades it            |
| [`check`](#check)                                                                                       | Validates the configuration, the work files and what sessions need |
| [`status`](#status)                                                                                     | Reports questions, messages, sessions, work and the runner         |
| `help`                                                                                                  | Prints the help of a command or topic                              |
| [`project add`](#project-add), [`remove`](#project-remove), [`rename`](#project-rename-and-role-rename) | Change the projects                                                |
| [`project transfer`](#project-transfer)                                                                 | Changes which harness leads                                        |
| [`role add`](#role-add), [`rename`](#project-rename-and-role-rename)                                    | Change the roles of a project                                      |
| [`session start`](#session-start), [`stop`](#session-stop), [`restart`](#session-restart)               | Run sessions in tmux                                               |
| [`session regroup`](#session-regroup), [`instruct`](#session-instruct)                                  | Correct the project group, and send startup instructions           |
| [`session join`](#session-join), [`leave`](#session-leave)                                              | Register a session at an address, or remove it                     |
| [`session list`](#session-list), [`check`](#session-check)                                              | Show the registered sessions                                       |
| [`session end`](#session-end), [`rebind`](#session-rebind), [`observe`](#session-observe)               | Run by hooks                                                       |
| [`msg send`](#msg-send), [`inbox`](#msg-inbox), [`show`](#msg-show)                                     | Send and read messages                                             |
| [`msg close`](#msg-close), [`history`](#msg-history)                                                    | Close messages and list their events                               |
| [`question open`](#question-open), [`answer`](#question-answer)                                         | Record a question to the user, and its answer                      |
| [`question cancel`](#question-cancel), [`list`](#question-list)                                         | Cancel or list questions                                           |
| [`work list`](#work-list), [`show`](#work-show), [`history`](#work-history)                             | Read work items                                                    |
| [`work new`](#work-new), [`take`](#work-take), [`drop`](#work-drop)                                     | Create an item, and take or give it up                             |
| [`work block`](#work-block), [`unblock`](#work-unblock)                                                 | Record what an item waits for                                      |
| [`work review`](#work-review), [`ready`](#work-ready), [`close`](#work-close)                           | Bring an item to its release                                       |
| [`work sync`](#work-sync)                                                                               | Shares work through Git                                            |
| [`summary start`](#summary-start), [`close`](#summary-close)                                            | Replace old work files with summaries                              |
| [`store verify`](#store-verify), [`prune`](#store-prune)                                                | Check and shorten the journal                                      |
| [`wake pause`](#wake-pause), [`resume`](#wake-resume)                                                   | Hold back and release wakes                                        |
| [`wake serve`](#wake-serve), [`stream`](#wake-stream)                                                   | Run by a harness to receive wakes                                  |
| [`harness extension`](#harness-extension)                                                               | Prints the path of the Pi extension or Pi Roam plugin              |

### Global options

Every command accepts these options once each, anywhere before `--`. `--root` and `--format` take
their value as `--NAME VALUE` or `--NAME=VALUE`.

| Option                | Meaning                                                                        |
| --------------------- | ------------------------------------------------------------------------------ |
| `--root DIR`          | The [root](#root) of the workspace.                                            |
| `--format text\|json` | Text by default; JSON for programs. See [output](#output-and-exit-status).     |
| `-h`, `--help`        | The help of the command or topic the other words name.                         |
| `--version`           | The version; with `--format json`, `{schema, version, interface, distSha256}`. |

`--format` takes only `text` or `json`; any other value is a usage error. `help [WORDS...]` prints the help the words name.

### Root

Every command reads one root: the directory holding `coordination-kit.json`. It is the first of:

1. `--root`;
2. a nonempty `COORDINATION_KIT_ROOT`;
3. the working directory, when it holds `coordination-kit.json`;
4. the workspace that the working directory's [workspace link](configuration.md#one-workspace-per-project) names, at the
   top of the checkout of a project;
5. the working directory.

No folder above the working directory is searched. A folder in a linked worktree means the same folder of
that repository's primary checkout, so a command run in an item's worktree reads the primary checkout's
configuration and store. [init](#init) alone refuses there, with `checkout-not-primary`. Where Git fails in
a linked worktree, for example after the primary checkout moved, the folder is its own root when it holds
`.coordination-kit/`; otherwise the command exits 1 with Git's error. Project files come from each project's
configured [path](configuration.md#projects-and-roles) under the root.

When the root has Coordination Kit in its own `node_modules`, that copy runs the command, whichever copy was
called. A kit on `PATH` thus works at the version that each workspace pins, `--version` and help included.
For `init` a newer copy that was called runs itself, because it [upgrades](#upgrade) the root.

### Identity

The caller is the calling session in the [registry](registry.md): the session whose harness and
conversation are `CLAUDE_CODE_SESSION_ID` on Claude, `CODEX_THREAD_ID` on Codex, `PI_SESSION_ID`
on Pi or `PI_ROAM_SESSION_ID` on Pi Roam. It acts for its address. A Claude subagent shares its parent's session ID. A Codex child thread acts as its nearest
spawn ancestor registered on Codex, as its rollout under `$CODEX_HOME/sessions` (default
`~/.codex/sessions`) records it. A Claude conversation that no session has, whose transcript proves
its `/clear` from a session's conversation, is that session: its first command records the new
conversation. A plain shell, with no such variable set, is the operator, recorded as the reserved
identity `coordination-kit/operator`. No command takes an identity flag.

- Writes are attributed to the actual caller. A session caller must own what it changes
  (`owner-mismatch`, `recipient-mismatch`); the operator may act on any record.
- `session join`, `msg inbox`, `question open` and `wake serve`
  need a session and refuse a plain shell with `session-required`.
- A session that matches no registered session is `caller-unbound`, with the join command as `reason`.
  With two session variables
  set, the caller is `caller-ambiguous`.
- Read-only commands need no identity.

Pi gives each command of its bash tool `PI_SESSION_ID`; the Coordination Kit plugin gives each
command of a Pi Roam session's bash tool `PI_ROAM_SESSION_ID`.

`VIBE_SESSION=1` identifies the Vibe harness only. A Vibe caller needs an active
marker matching its live `vibe-rs` ancestor, conversation, address and checkout. Unverified callers
are `caller-unbound`; a simultaneous Claude or Codex session ID is `caller-ambiguous`. A wake whose
target is a Vibe session, or a Claude session without a wake server, is `refused` with
`manual-inbox-required` when the other guards clear. Pending messages
remain in the inbox. AI review runs only from Claude and Codex: another harness is refused with
`ai-review-harness-unsupported`.

`msg send --from ADDRESS` is the one command that names its sender; see [msg send](#msg-send).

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

A work item is `PROJECT:WORK_ID`, or `WORK_ID` alone for the project holding the working directory, else the
only project. Every work reference takes this form: the item of a `work` verb, `--work`
and `--parent`. A work file's `role` and `work new --role` are the name of a role of the item's project.

### Selection

The commands that [run sessions](#run-sessions) take `[ADDRESS...] [--session NAME]... [--harness HARNESS]`:

- `ADDRESS` selects the sessions at an address, and `PROJECT` those of every role of the project.
- `--session NAME` adds one session by its name, as `session list` prints it, and may repeat. A name is never
  an ADDRESS; the refusal then gives the `--session` form.
- `--harness HARNESS` keeps only the sessions of `claude`, `codex`, `vibe`, `pi` or `pi-roam`.
- `--all` is every session and excludes the others. `session stop`, `restart`, `regroup` and `instruct` need
  it or another selection.

### Durations

An option that takes a length of time takes a whole number with a unit, `ms`, `s`, `m` or `h`,
such as `30s`, `15m` or `2h`, or `0`. Any other value is a usage error.

### Output and exit status

Commands print short plain text: what happened, the item, address or message it concerns, and a `Next:`
line when a command follows. Titles, reasons and other recorded text print on one line, or as an
indented block for a body, with control characters escaped. The wording may change in any release.

With `--format json` a command prints one JSON object, whose first key is `schema`. The fields in
this reference are those of the JSON. The commands whose output a program reads have one format and
ignore `--format`: [wake serve](#wake-serve), [wake stream](#wake-stream) and
[harness extension](#harness-extension).

Validation results, from [check](#check) and [session check](#session-check), report
`{schema, ok, problems, warnings}` plus their own facts. `problems` and `warnings` are lists of
`{code, message, path?, line?, subject?}`: `subject` is the project or address concerned, `path` is
relative to that project's directory, or to the root without a subject, and `line` is 1-based. A
problem fails the result and a warning does not. In text each is one line,
`error: SUBJECT: MESSAGE (CODE)` or `warning: SUBJECT: MESSAGE (CODE)`, where `SUBJECT` is the most
specific thing to fix: a file as `PROJECT:PATH` or `PROJECT:PATH:LINE`, else the session, address or project. The
report ends with one count line, such as `2 problems, 1 warning in 12 work files of ops` or
`No problems in 12 work files of ops`.

Stdout carries the answer to what was asked and stderr says why a command did not do it; nothing
prints on both. Every command follows one exit status rule:

| Exit | Meaning                                                                                      | Stderr                                                                       |
| ---- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 0    | Success.                                                                                     | Nothing.                                                                     |
| 1    | Problems reported in the command's stdout report.                                            | Nothing.                                                                     |
| 1    | Unexpected or transient: an I/O, lock, Git or validation failure, or a transient code below. | `coordination-kit: MESSAGE`, or `coordination-kit: CODE[: REASON]`.          |
| 2    | A usage error: bad arguments, a malformed value, an unknown option.                          | `coordination-kit: MESSAGE` and `Hint: run coordination-kit COMMAND --help`. |
| 3    | A refusal: the command will not do this as asked.                                            | `coordination-kit: REASON (CODE)`, or `coordination-kit: CODE`.              |

With `--format json` a refusal is one JSON line, `{"error": CODE}`, the last on stderr; it adds
`reason`, the text's message, when there is one, as in
`{"error":"session-unknown","reason":"nobody"}`. The reason names what was refused or says what the
caller can do. `question answer` also adds `pending`, `project remove`
adds `project` and `blockers`, and `msg close` of several messages adds the `id` of the one that failed, unless `reason` is that ID.
Usage errors and exit 1 failures are text in both formats. A usage error names the option or
argument, never a value: `unknown option --x`, `WORK is required`.

Commands whose normal result can be negative print their report and exit 1 with nothing on
stderr: [check](#check) and [session check](#session-check) with problems,
[work review](#work-review) with findings or `needs-decision`,
[work close](#work-close) with CI runs that have not passed, and
[summary close](#summary-close) with problems,
[work sync](#work-sync) with conflicting or invalid items, and each
[work transition](#sync-after-a-transition) whose sync needs handling. [status](#status) exits 1 when it could not read a source, which its report names. [work list](#work-list)
prints its report, then fails when a source could not be read. The commands that
[run sessions](#run-sessions) print what they did on stdout, their problems and warnings as text on stderr,
and exit 1 with problems. Retry only a transient exit 1, which prints on stderr.

These codes are transient and exit 1 rather than 3:

| Code                                            | Cause                                                                        |
| ----------------------------------------------- | ---------------------------------------------------------------------------- |
| `journal-busy`                                  | The store is locked by another writer.                                       |
| `work-sync-busy`, `work-local-changed`          | Another sync holds the project's sync lock, or work was recorded during one. |
| `registry-unavailable`, `registry-conflict`     | The registry cannot be read, or changed during the command.                  |
| `project-git-failed`                            | Git could not read a project's checkout; `reason` names the failure.         |
| `config-conflict`                               | `coordination-kit.json` changed during a command that changes it.            |
| `forge-cli-unavailable`, `forge-request-failed` | The forge CLI is missing or its request failed.                              |
| `work-remote-unreachable`                       | `work sync` could not reach the remote.                                      |
| `work-push-unconfirmed`                         | The journal branch kept moving while `work sync` pushed.                     |
| `status-incomplete`                             | A source of `work list` was unavailable; the report is partial.              |
| `ai-review-provider-failure`                    | The reviewer could not be run.                                               |

Every other refusal code exits 3. Besides each command's own codes, any command may refuse with
`config-missing` (the root has no `coordination-kit.json`; `reason` names its expected path),
`config-invalid` (it does not parse or validate), `registry-invalid`, `registry-role-unconfigured`, `project-unavailable`
(a project's directory is missing or outside its checkout), `address-unknown` or `project-unknown`.
`address-unknown`, `project-unknown`, `recipient-unknown` and `owner-unknown` carry
the address or project as `reason`, as in `coordination-kit: nope (address-unknown)`. A refusal for a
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

`interface` of `--version --format json`, the same number as `coordinationKitInterface` of the package's
`package.json`, counts the incompatible changes to the interface below. A caller accepts a Coordination Kit by it,
not by its version. It is `5` and covers the following, where a
command without another note exits 0 and prints JSON, with its `schema`, for `--format json`:

- The start of the CLI: `dist/cli.js` run with `node`, the package's `bin` entry, `--root`,
  `COORDINATION_KIT_ROOT` and the [operator](#identity) as the caller without a harness variable.
- The [exit statuses](#output-and-exit-status), and with `--format json` a refusal's
  `{"error": CODE}` as the last line of stderr, with a `CODE` of lower-case letters, digits and
  hyphens, at most 64.
- `coordination-kit.json` [schema 4](configuration.md), except the `reviewers` of `review`.
- `--version --format json`: `version`, `interface`.
- [session list](#session-list): `revision`, `root`, `stateDir`, `codexControlSocket`; of `projects`, `project`,
  `name`, `path`, `instructions`; of `roles`, `address`, `project`, `base`, `cwd`, `codexNativeCwd`,
  `claudeLaunchCwd`, `instructions` and `sessions`, with `name`, `harness`, `conversation`, `lead`,
  `clearedFrom`, `codexResetFrom`, `frontend`.
- [session check](#session-check), exit 0 or 1: `ok`, `revision`, `problems`, `warnings`; of `sessions`,
  `name`, `address`, `harness`, `conversation`, `exists`, `running`, `socket`, `items`, `lost`.
- [session join](#session-join) with `--harness` and `--conversation`, also for a member: `address`,
  `session` with `name`, `harness` and `conversation`, `items`, `lost`.
- [session rebind](#session-rebind): `harness`, `session`, `address`, `conversation`, `bound`,
  `duplicate`, `registry`, `replaced`.
- [check](#check), exit 0 or 1: `ok`, `problems`, `warnings`.
- Each problem and warning of `check` and `session check`: `code`, `message` and the optional `path`,
  `line` and `subject`.
- [status](#status), exit 0 or 1: `root`, `addresses`, `complete`, `store` with `status` (`available`,
  `absent` or `unavailable`) and, when `unavailable`, `reason`; `wakes`; `status` of `runner`; `address` of
  `pendingQuestions`; `to` of `unread`; `sessions`, `work`, `next`, `problems`, `warnings`.
- [question list](#question-list) with `--state pending`: `id`, `address`, `session`, `state` of
  `questions`.
- [wake pause](#wake-pause) and [wake resume](#wake-resume): `paused`.
- [msg send](#msg-send) with `--from`, `--to`, `--session`, `--key` and
  `--body-file`: `duplicate`, `id`, `state` and `senderVerification` of `message`, `status` of
  `wake`, and the [message ID a key gives](messages.md#message-keys).
- [harness extension](#harness-extension): one absolute path as text.
- [wake serve](#wake-serve) as a stdio server.
- The requests and replies of the Pi Roam plugin's socket, in [messages](messages.md#pi-wake-relay).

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
- `docs/work/`, and `docs/roles/ROLE.md` for each named role, for you to
  [fill in](configuration.md#instructions);
- the managed `coordination-kit: standalone` section of `AGENTS.md`, unless Git tracks that file. It gives agents the
  exact command, `node ENTRY --root ROOT`, since a shell function does not persist between their commands,
  and names [`session join`](#session-join), which prints the rules for the work;
- lines in `.git/info/exclude` for `/AGENTS.md` and `/.worktrees/`, when Git does not ignore them already.

In an existing workspace it leaves the settings alone and refreshes what it manages: the section and the
exclude lines of the root and of each project's checkout, and each checkout's
[workspace link](configuration.md#one-workspace-per-project). Projects that share a checkout share one section. In a workspace of
several projects the options above are `init-options-unsupported`.

The text has one line per file, `Created`, `Updated` or `Kept`, and then the next commands. The JSON is,
for a workspace of one project and for one of several:

```text
{schema, project, roles, defaultRole, configFile, registryFile, revision, duplicate, kit,
 scaffold: {workDirectory, createWorkDirectory, roleInstructions: [{address, path, action}],
            instructions: {action, content, path}, localExclude, next}}
{schema, projects, configFile, registryFile, revision, duplicate: true, kit,
 instructions: [{projects, action, content, path, link, localExclude}], unavailable: [{project, reason}]}
```

`kit` is `{files, from, to}` after an install, else null. An `action` is `create`, `update`, `preserve` or
`preserve-tracked`. `unavailable` names each project whose checkout cannot be read, where nothing is written.

| Refusal                    | Meaning                                                                                                               |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `checkout-not-primary`     | The folder is a linked worktree or not the top of a checkout.                                                         |
| `state-not-ignored`        | Git does not ignore a folder that the kit needs. The reason has the lines for `.gitignore`, which `init` never edits. |
| `state-dir-tracked`        | Git tracks files of `.coordination-kit/`.                                                                             |
| `instructions-not-ignored` | A `.gitignore` rule overrides the exclude line of `AGENTS.md`.                                                        |
| `project-root-conflict`    | The repository is a project of another workspace. Run [`project remove`](#project-remove) there first.                |
| `init-config-conflict`     | The options differ from the configuration, or it changed during the command.                                          |
| `registry-without-config`  | The state folder has a registry, but `coordination-kit.json` is gone.                                                 |
| `path-conflict`            | A file or folder that the kit needs exists as something else.                                                         |

#### Upgrade

When the root's `package.json` names Coordination Kit, `init` of a newer release installs that release there
with npm and pins it. It changes no setting and no other package. Call the new release from its archive or a
newer copy on `PATH`, because the installed copy is the old one; see
[upgrade](../guides/operations.md#upgrade). It creates no `package.json`: without the entry nothing is
installed. npm refuses the install when the installed Delivery Kit does not accept the release. A failed
install restores `package.json` and the lock file.

An upgrade is refused with `runner-running` while the [managed delivery runner](../guides/delivery.md) runs,
with `runner-unknown` when that cannot be told, and with `kit-newer` when `package.json` names a newer release
than the one that runs.

### check

```text
coordination-kit check [PROJECT...]
```

Read-only validation of every configured project, or of the projects named. Without `PROJECT` it also checks what
[sessions need](#problems-of-sessions) to launch, and when
[delivery is configured](../guides/delivery.md) runs Delivery Kit's check and lists its findings. For each project it checks work-file
front matter in the working tree. Run from a linked worktree of a project's checkout, it reads that
worktree's work files for each project in the checkout; every other project, and every project from anywhere
else, is read from its primary checkout. Configuration, role instructions and remotes are always the
root's and the primary checkout's. Prints one [line](#output-and-exit-status) per problem and
warning, then the count line. The JSON is

```text
{schema, ok,
 projects:     [{project, path, checkout, workItems}],
 problems: [{code, message, path, line?, subject}],
 warnings: [{code, message, path, subject}]}
```

and exits 1 when there is any problem, 2 on a usage error. `checkout` is the absolute path of the
checkout the project's files were read from, null when the checkout cannot be read. Each problem's
`subject` is its project ID and its `path` is relative to that project. The work-file rules and their
codes are in [work files](work-files.md#check). A project checkout that cannot be read is
`project-unavailable`. `warnings` names each [size limit of the summaries](work-files.md#summaries) that
is close, and each checkout without a Git remote as `remote-missing`; a warning does not change `ok`
or the exit status.

The [workspace link](configuration.md#one-workspace-per-project) of a project's checkout outside the root's must name this
workspace: a missing or wrong one is `link-invalid`, which `init` repairs, one whose workspace cannot be read
is `workspace-unknown`, and a checkout of two workspaces, or a project with its own `coordination-kit.json`, is
`project-root-conflict`. Each role the project declares in
`roles` needs its own [instructions](configuration.md#instructions): when its file or the root
directory is missing, an `instructions-missing` problem; when its file is also a project's
instructions, an `instructions-name-conflict` problem. Their `path` is the file, and each message
names the role. A project without declared roles needs no role instructions, and project instructions are
never a problem. A project checkout with several Git remotes is a `remote-ambiguous` problem, naming the remotes but never their URLs, and one whose remote has no
HEAD ref is `branch-unresolved`; see
[remote and default branch](configuration.md#remote-and-default-branch). Each message says how to
fix it. See [work files](work-files.md) and
[project documentation](../guides/project-documentation.md).

## Projects and roles

### project add

```text
coordination-kit project add PATH... [--project ID] [--name NAME] [--short SHORT] [--role ROLE]...
coordination-kit project add [PATH...] --move [--workspace PATH]
```

Adds the repository at each PATH, the top of a primary Git checkout, to the workspace. The options are those of
[`init`](#init) and take a single PATH. It adds the project to `coordination-kit.json` and creates in its checkout
what `init` creates in the root's, with the [workspace link](configuration.md#one-workspace-per-project) to the workspace.
Only the operator or a session of the project at `.` may run it. It works while sessions run, and commits nothing.

One that is here already changes nothing. The JSON is
`{schema, projects: [{project, path, duplicate}], config, duplicate, files, moved, next}`, where `files` lists what to
commit, `next` the commands to run, and `moved` is null without `--move`.

- `project-root-conflict`: the project is in another workspace, which the reason names. Add `--move` to bring it
  over.
- `project-id-unavailable`: another project has the ID, or the directory's name gives none. Add the project alone, with
  `--project`.
- `checkout-not-primary`: a PATH is not the top of a primary checkout.
- `workspace-unknown`: the workspace that the checkout names cannot be read.

#### Projects of another workspace

`--move` brings the projects at each PATH over from their workspace, and with `--workspace PATH`, instead of the
PATHs, every project of the workspace there. Stop the sessions of the projects first. The options that name a project
do not go with it.

Moved are the project's entry in the configuration, its sessions, pending questions, open messages and started
work, with their IDs and times. Its older history and the `launch` and `review` settings stay in the old
workspace. Instructions files outside the project's checkout are copied. When every project moved, the old
configuration goes to `OLD/.coordination-kit/moved/`, and `--root OLD/.coordination-kit/moved msg history`
reads the old history.

Afterwards commit both configurations, and run `session start` for the projects. A move that stopped part way
finishes when repeated. `moved` in the JSON is `{schema, from, to, projects, sessions, messages, questions, work,
copied, instructions, unavailable, history, config, removedConfig, next, resumed}`.

| Refusal                 | Meaning                                                                                                              |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `session-running`       | A session of the projects runs, or that cannot be told.                                                              |
| `move-blocked`          | A project cannot leave alone, as when it shares a checkout with one that stays or `launch.delivery.notify` names it. |
| `move-pending`          | An earlier move is unfinished. The reason has the command that finishes it.                                          |
| `move-same-workspace`   | The projects are in this workspace already.                                                                          |
| `name-taken`            | A project here has the ID or short name, or had it.                                                                  |
| `session-name-taken`    | A session here has the name.                                                                                         |
| `item-taken`            | This store has a message, question or work item with the ID.                                                         |
| `instructions-conflict` | Another instructions file is where one would be copied.                                                              |

### project remove

```text
coordination-kit project remove PROJECT
```

Removes a project from the workspace, for a project that has ended or goes on alone. To bring it to another
workspace with its open state, use [`project add --move`](#projects-of-another-workspace) there.
It removes:

- The state directory: the project's sessions' wake files, wake server files and wake locks.
- The registry: the project's sessions.
- `coordination-kit.json`: the project's entry.
- The [workspace link](configuration.md#one-workspace-per-project) of its checkout, when no other project of the workspace is there.

It writes them in that order, so a run that stops in between leaves a valid root, and running it
again finishes the removal. The project's history stays in the journal and reads as before;
[work list](#work-list) lists only its started, unfinished records while it is not configured,
and a send to it is refused with `recipient-unknown`, as for any address the configuration
does not name. Work files,
instructions files and the project's checkout are unchanged. The project may be configured again, in this
root or another: its history then reads again. A project removed from the configuration by hand while
the registry keeps its sessions has those sessions removed.

- Only the operator or a session of the project at `.` may do this; another session is refused with
  `caller-unauthorized`. `PROJECT/ROLE` is a usage error.
- Refusals (exit 3): `project-unknown`, `PROJECT` is not configured and the registry has no session of
  it; `root-project-protected`, `PROJECT` is the project at `.`.
- `remove-blocked` (exit 3) names everything that keeps the project. `reason` lists
  each blocker as `KIND ID`, and the line adds `project` and `blockers`, each `{id, kind, settle}`
  where `settle` says how to clear it:

  | Kind              | ID                | Blocks while                                                                                                                         |
  | ----------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
  | `session`         | session name      | A session of the project is known to run.                                                                                            |
  | `session-unknown` | session name      | The Codex control socket does not answer, so whether the session runs is unknown.                                                    |
  | `work`            | `PROJECT:WORK_ID` | A work item of the project, or owned by one of its roles, is started and unfinished, and no summary on the default branch covers it. |

  `work close` reads the item's work file through its configured project, so started work is settled
  before the removal. For a project that is not configured, `settle` says to add it to
  `coordination-kit.json` again first.

  ```json
  {
    "error": "remove-blocked",
    "reason": "session game-tech; work game:g-0001",
    "project": "game",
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

The JSON is `{schema, project, roles, config, registry: {revision} | null, removed, open}`, where `removed`
lists the files removed and `open` what the project leaves open in the store, each `{id, kind,
settle}`, for the operator to settle afterwards:

| Kind       | ID          | Open while                                                      | `settle`                                    |
| ---------- | ----------- | --------------------------------------------------------------- | ------------------------------------------- |
| `question` | question ID | A role of the project has a pending question.                   | `question answer ID, or question cancel ID` |
| `message`  | message ID  | A message to a role of the project is not closed, taken or not. | `msg close ID`                              |

### project transfer

```text
coordination-kit project transfer ADDRESS... --harness claude|codex|pi|pi-roam|vibe
```

Makes the session of that harness the lead at each address, and of every role of a `PROJECT`. Where the harness has
no session, it creates and starts one, and a stopped one is started, as [`session start`](#session-start)
does. The former lead keeps running and comes next after the new one. What a session took, its items and its
questions stay with it, and the messages that no session has taken go to the new lead, which is woken for
them.

The JSON is that of `session start` plus `roles: [{address, lead, harness, previous}]`, where `previous`
equals `lead` when that session led already. A lead that stays as it was, because the new session is not live,
is the problem `lead-not-changed`. `registry-conflict` means that the registry changed meanwhile; run the
command again.

### role add

```text
coordination-kit role add PROJECT/NEW
```

Adds a role to a configured project, also one in use: its sessions keep running and keep their names,
and the markers of its Vibe sessions follow the rename.

- A project with several roles gets `NEW` appended to its `roles`.
- The unnamed role of a project without `roles` becomes `PROJECT/main`: `roles` becomes `["main", NEW]` with
  `defaultRole` `main`, and the registry and the store's history follow as in a
  [role rename](#project-rename-and-role-rename). Its work files have no `role`, so they belong to `main`.
  `PROJECT/main` as `NEW` is `role-exists`.
- A role the project already has is `role-exists`, and a project the configuration does not name
  `project-unknown`. The operator or a session of the project may add; another session is refused with
  `caller-unauthorized`, whose `reason` starts `role add is not authorized`. `PROJECT` without a role name is a usage
  error.

It creates the [instructions file](configuration.md#instructions) of the new role, and of `main`, for you to
fill in, and refreshes the managed `AGENTS.md` section. Then commit `coordination-kit.json` and the
instructions, and start a session with
`session start PROJECT/NEW --harness HARNESS`. A command that stopped
part way finishes when repeated, with `resumed: true`, while a session or a store record is still
under `PROJECT`; without one the repeat is `role-exists` and writes nothing. The JSON is
`{schema, address, renamed: {from, to} | null, config, files, registry: {revision} | null, resumed}`.

### project rename and role rename

```text
coordination-kit project rename PROJECT NEW
coordination-kit role rename PROJECT/OLD PROJECT/NEW
```

Renames a project, or one role of a project, everywhere in one step:

- `coordination-kit.json`: the project key, or the role in `roles` and `defaultRole`.
- The registry: each session's address, and the name of each session whose session base
  changes, keeping its harness: `bob-codex` becomes `robert-codex`. The renamed sessions' wake files,
  wake server files and wake locks are removed, and their outstanding wakes settled, so the next
  message wakes each under its new name.
- The store: a `name.renamed` event in the journal with the renamed sessions. Events keep the names
  they recorded and read under the new ones: messages, questions, sessions, work records, their
  owners and assignees, and `OLD:WORK_ID` references in links.
- For a role, each work file in the project's working tree whose `role` names the former one.

Other kits' state folders keep their paths. Commit `coordination-kit.json` and the rewritten work
files afterwards. Until then, a committed work file's `role` that has the former name
resolves to the new one through the store's renames. The former name addresses nothing and is
never configured again.

- The operator or a session of the renamed project may rename; another session is refused with
  `caller-unauthorized`.
- `project rename` with `PROJECT/ROLE`, `role rename` without, two roles of different projects and `OLD` equal
  to `NEW` are usage errors.
- Refusals (exit 3), before anything is written: `name-reserved`, either name is
  `coordination-kit/operator` or `coordination-kit/watchdog`; `project-unknown` or `address-unknown`, `OLD` is not
  configured, or was renamed to another name; `name-taken` with `NEW` as `reason`, `NEW`
  is configured, is a former name or owned work records, questions, received messages or sessions
  in the store, as a [removed](#project-remove) project did; `session-name-taken` with the
  name as `reason`, a session at another address has a new session name; `session-running` with the
  names as `reason`, a session to rename is known to run or its state is unknown.
- `config-conflict` and `registry-conflict` (exit 1): the configuration or registry changed
  during the command; run it again.

The configuration is written first and the journal last. When the command stops in between, run
it again: with `NEW` configured and `OLD` not, it finishes the registry, the work files and the
journal record and reports `resumed: true`. The JSON is `{schema, kind, from, to, roles: [{from, to}],
sessions: [{from, to}], config, registry: {revision} | null, workFiles: [PATH], resumed}`.

## Status

### status

```text
coordination-kit status [ADDRESS...]
coordination-kit status --instructions
```

Read-only report of every project, or of the projects and roles named: pending questions, unread messages (without
those [for information only](messages.md#messages-for-information-only)), sessions, the delivery runner, work,
and what to do next. It uses no network and changes nothing. A source that does not answer within five
seconds counts as unreadable.

The last line of the text names `status --instructions`, which tells an agent how to report the status to the
user. It reads nothing else, and its JSON is `{schema, instructions}`. The JSON of the report is schema 7:

```text
root, addresses   the root, and the addresses given
complete          false when a source could not be read
store             {status: available | absent | unavailable, reason?}
pendingQuestions  [{id, address, session, title, work, options, state, openedAt, ...}], or null
unread            [{id, from, fromRoot, to, session, wake}], or null
wakes             {paused}
runner            {status: running | not running | not configured | unavailable, reason?, runnerLockHeld,
                  idle, notify, identityStatus, deliveryKitVersion}
sessions          [{name, address, lead, harness, conversation, state: live | stopped | blocked | unknown,
                  reason?, cwd, launchCwd?, pane?, tmuxSession, mode, group, regroup?, waitsForAnswer?}]
work              [{project, live: {commit, tag, at}, shipsNext, delivery: {mode, state, next, pushed, ci,
                  deployment}, branches, items: [{id, title, milestone, blocked, session}]}]
next              the commands that are left to run
problems, warnings
instructions      the command that prints how to report this
```

- Null means unknown. In `live`, all fields null means that nothing is deployed or tagged.
- `session` of a question is the asker, or the lead it passed to when the asker left; of a message, the
  session it was sent to with `--session`, else null.
- `live` is what Delivery Kit deployed last, else the newest tag on the default branch, and `shipsNext` has the
  subjects of the commits after it. `delivery` is null for a project without Delivery Kit. `branches` lists the
  local branches with their own commits or worktree. Git is read without a fetch.
- `group` is `{state: verified | unverified | none | unsupported, directory, reason?}`, the
  [group](../design/architecture.md#session-groups) of the session in the Claude or Codex app, and `regroup`
  the last [regroup](#session-regroup) of its conversation.
- `waitsForAnswer` is true for a live Claude session that shows a question to the user. A stopped session with
  a `pane` left one behind, which its next start uses again.

`status` exits 0 when it read every source, whatever it found, and 1 with `complete: false` when it could not.
Each unreadable source is a problem whose code ends in `-unavailable`. Without a report it refuses, as with
`address-unknown` or `config-missing`. A root without a store reports `absent`, one without tmux has no panes,
and without a Codex server its sessions get a warning.

The sessions' other findings are in [problems of sessions](#problems-of-sessions). `wake-server-stale` names a
session whose wake server runs an uninstalled release: reconnect it with `/mcp`, or restart the session.

## Sessions

A session is a harness and a conversation ID. It works at one [address](#addresses), which has at most one
session per harness, and has a name unique in the workspace: the base name of its role, else `BASE-HARNESS`
when another session has that. The base is the project ID for a project with one role and `SHORT-ROLE` for a project with
several. The name stays until the session leaves, through `/clear`, a Codex reset and a restart. The lead is
the session that joined first, unless [`project transfer`](#project-transfer) chose another. Stopping a session does
not remove it, so its next start resumes the conversation.

A session runs when its wake server's process lives (Claude), its wake relay's process lives (Pi
and Pi Roam), the Codex control socket lists its thread as loaded (Codex) or its live marker exists
(Vibe). A Claude session without a wake server file is assumed to run while its conversation exists or
its transcripts cannot be read: it keeps its items and taken messages, but messages are offered to, and wakes
go to, a session known to run first, and a wake to it is refused with `manual-inbox-required`. It does not
keep a rename or `project remove` from proceeding. It is unknown whether a Codex session runs while the control
socket does not answer. The kit checks this only when it is needed.

### session join

```text
coordination-kit session join [ADDRESS]
coordination-kit session join ADDRESS --harness claude|codex|pi|pi-roam|vibe --conversation ID
coordination-kit session join ADDRESS --vibe-hook
coordination-kit session join --instructions
```

Adds the calling session to an address, or resumes its membership without one, then records
the session start. It prints whether the session joined or was already a member, what waits for the session, the
next command and, under `For agents:`, the rules for its work. `--instructions` prints only the rules and reads
nothing else, for a session that a launcher joined or whose context was compacted; its JSON is
`{schema: 1, instructions}`. The JSON of a join is

```text
{schema: 2, joined, address, session: {name, harness, conversation, lead, joinedAt},
 items: ["PROJECT:WORK_ID"], lost: [{item, session}], counts: {inbox, questions},
 cleared?: {from}, replaced?: {from}, instructions?, next}
```

- `joined` is false when the membership already existed. `counts.inbox` counts the role's open
  messages that wait for this session, without those for information only. `next` names the next command: `msg inbox` with such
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
- With `--harness` and `--conversation`, a launcher joins a session before it starts, and the join
  counts as its start, also for a member. Only the operator or a session of the project at `.` may;
  another caller is `caller-unauthorized`. Another harness name is a usage error. The output has no `instructions`.
- The registry stores no directory for a session: it works in its project's directory in the primary
  checkout ([working directories](configuration.md#working-directories)), whatever directory it joins
  from.
- `instructions` is the text of the rules. A join writes no `AGENTS.md`; see [init](#init).
- A role has at most one session per harness. A new conversation takes the place of a session on its harness that
  has stopped: it keeps the session's name, lead, messages, items and questions, and the JSON adds
  `replaced: {from}`. While the session runs, or a Codex session may run, the join is `session-running`. A Claude
  session only assumed to run hands over, and its next command is `caller-unbound`.
- The first session of a role is named after it, and any other also after its harness, such as `dash-codex`. When a
  session at another address has that name, the join is `session-name-taken`.
- Sessions may join at the same moment. `registry-conflict` means that the same conversation did, or
  that the registry changed while a session was moved; run the command again.

Vibe's main `session_start` hook runs `session join ADDRESS --vibe-hook` with its JSON on stdin; `PROJECT`
as `ADDRESS` is the project's default role. The
hook must identify a root session, the exact configured checkout and a live `vibe-rs` ancestor.
A verified `/clear` from the same process moves the session to the new conversation, with
`cleared`. Only a successful join writes a new marker. A second live active marker for the same
conversation blocks identity until the ambiguity clears.

### session leave

```text
coordination-kit session leave [SESSION]
```

Removes the calling session, or the named one, from its address and removes its wake file, wake server file and wake lock. The store
records the leave: the open messages sent to that session alone close,
the messages it had taken return to `sent` and wake a running session of the role, its items have no
session, and its pending questions pass to the lead. The JSON is
`{schema: 2, session, address, lead}`, where `lead` is the role's lead afterwards or null. A session
may name itself; naming another needs the operator or a session of the project at `.`
(`caller-unauthorized`), and another session known to run, not only assumed to, is
`session-running`. The operator must name a session (`session-required`); an unknown name is
`session-unknown`. A leave that stopped part way finishes when repeated.

### session end

```text
coordination-kit session end ADDRESS
```

Vibe's main `session_end` hook passes its JSON on stdin; `PROJECT` as `ADDRESS` is the project's default role.
Coordination Kit marks the matching
process, address and conversation marker inactive, keeping it for a later clear. A delayed end for
another conversation has no effect. The JSON is `{schema: 2, address, conversation, retired}`, with
`retired` true only when an active marker changed.

### session rebind

```text
coordination-kit session rebind SESSION --from OLD_UUID --to NEW_UUID
```

Moves a Codex session to the thread a reset (`/clear` or `/new`) started, after a launcher has
proved the reset in the session's managed pane. Run as the operator or the session itself. The two
IDs must be canonical UUIDs (a usage error otherwise) and differ (`conversation-id-invalid`). The source must be the session's current conversation, and
the target an unnamed, loaded root thread no other session has. Coordination Kit reads both threads,
each in the role's checkout or the root, then verifies the target with
`thread/loaded/list` before changing the registry under its revision lock. A target with a native
Codex project must match that of the source.

The JSON is `{schema, session, address, harness, conversation, bound, replaced: {from, revision},
registry: {revision}, seq, duplicate}`. A change has `bound: true`, `duplicate: false`; an exact
retry has `bound: false`, `duplicate: true` and the recorded session sequence. A session of
another harness is `rebind-not-codex`, an unproved thread `rebind-thread-unverified`, an
unavailable native probe `rebind-native-unavailable` and a changed source
`rebind-source-mismatch`.

### session list

```text
coordination-kit session list [ADDRESS...] [--harness HARNESS]
```

Prints every project and role, or those named, with the sessions in the [registry](registry.md), and with
`--harness` only that harness's sessions and the roles that have one. Needs no session. `revision` is the registry revision. `root` and
`stateDir`, Coordination Kit's own state folder, are absolute paths with links resolved; other
kits derive their state folders from `root` as `<root>/.<kit>/`
([kit state](configuration.md#kit-state)).

```text
{schema: 2, revision, root, stateDir, codexControlSocket,
 projects:  [{project, path, branch, short, name, instructions}],
 roles: [{address, project, short, role, default, base, cwd, codexNativeCwd, claudeLaunchCwd,
          instructions,
          sessions: [{name, harness, conversation, lead, joinedAt, clearedFrom, codexResetFrom,
                      frontend}]}]}
```

- `role` is null for a project's only role. `base` is the base of its session names. `sessions` has
  the lead first; it is empty for a role without sessions.
- `short` and `name` are the project's configured
  [short and display names](configuration.md#projects-and-roles), each defaulting to its ID.
- `cwd` is where the role works, its project's directory in the project's primary checkout
  ([working directories](configuration.md#working-directories)), reported whether or not it exists.
  `codexNativeCwd` is the directory used for Codex grouping: `root` for a project with one role and
  `cwd` for a project with several. `claudeLaunchCwd` follows the same rule and is where a launcher
  starts a Claude session, so the Claude app groups it by workspace.
- A project's `instructions` are its [project instructions](configuration.md#instructions), which apply
  to every role of the project; a role's are its own, null for the role of a project without `roles`.
  Each is null when the file is missing.
- `codexControlSocket` is the control socket path, so a launcher can start the first Codex session;
  an invalid [socket setting](#codex-control-socket) refuses `codex-control-socket-invalid`.
  `stateDir` is reported before the state folder exists, and a root without a registry reads as
  revision 0 with no sessions.
- `clearedFrom` lists the conversations a Claude, Vibe or Pi session was cleared from and
  `codexResetFrom` the proven Codex reset predecessors, oldest first, each at most 16. `frontend` is
  the process that shows the session, `{conversation, cwd, pid, startTime}`: for a Vibe session
  exactly one live active marker matching it, for a Pi session the Pi process its live wake relay
  recorded for its current conversation; else null. A launcher uses it to find a session's terminal. A project's `branch` is its checkout's
  [default branch](configuration.md#remote-and-default-branch). All paths are absolute.

### session check

```text
coordination-kit session check [ADDRESS...] [--harness HARNESS]
```

Checks each session, or those at the addresses named: does its harness have its
conversation (a Claude transcript, a Codex thread read through the control socket, or a Vibe
live marker), does it run (with `--harness`, only the sessions of that harness), and does the Codex control socket answer. Sends nothing and needs no
session. The JSON is

```text
{schema: 2, ok, revision, problems: [{code, kind, subject, message}],
 warnings: [{code, kind, subject, message}],
 sessions: [{name, address, harness, conversation, exists, running, socket, items, lost}]}
```

- `kind` is `role`, `session` or `socket`; `subject` is the address, the session name or the socket
  path.
- `exists` and `running` are true, false or null when unknown. A Vibe session's `exists` is
  false until its start hook first ran, then true while a live marker names it, else null. A Pi or
  Pi Roam session's `exists` is null: the kit does not read their session stores.
  `socket` is whether the Codex control socket answered, null for other harnesses. `items` are the
  items the session has, and `lost` those another session took from it since its last start.
- The one problem is `codex-socket-unavailable`. A missing conversation is the warning
  `conversation-missing`, so a session recorded before its first launch leaves `ok` true. A Claude
  or Codex conversation whose harness could not be read has `exists` null and the warning
  `conversation-unknown`. A session that is not running is neither a
  problem nor a warning. A role without sessions is the warning `role-empty`.
- Claude sessions are checked against the transcripts under `$CLAUDE_CONFIG_DIR/projects`, else
  `$HOME/.claude/projects`; Codex sessions share one control connection, opened only when a
  checked session is on Codex. Exits 0 when there is no problem, else 1 after the report.

#### Codex control socket

Wakes, `session list` and `session check` use `$CODEX_CONTROL_SOCKET` when it is set, else
`$HOME/.codex/app-server-control/app-server-control.sock`. A set `CODEX_CONTROL_SOCKET` that is
not a nonempty absolute path, or a relative `HOME` without it, never falls back to the default:
`session list` refuses with `codex-control-socket-invalid` when it would report the socket, and
`session check` reports `codex-socket-unavailable`.

## Run sessions

These commands run sessions in tmux, or on a Pi Roam server, as [running sessions](../guides/run-sessions.md)
describes. Sessions that you start yourself and that run [`session join`](#session-join) need none of them.
[Launch design](../design/architecture.md#launch) has the reasons.

`session start`, `stop`, `restart` and `regroup` hold one lock. Each waits up to 10 seconds for another and then
fails. Their reports, in JSON, have `ok`, `sessions`, `problems`, `warnings` and the fields below. `ok` is true
when `problems` is empty. A session is `{name, address, harness, state, pane?, tmuxSession, group}` with what
the command did as `action`.

When the selection has the session that runs the command, a detached process in the tmux server does the work
after its turn. The `state` is then `scheduled`, `detachedOutput` names the file with the output, and
[`status`](#status) shows the outcome.

### session start

```text
coordination-kit session start [ADDRESS...] [--harness HARNESS] [--trust PATH]...
coordination-kit session start [ADDRESS...] --session NAME... [--trust PATH]...
```

Starts the [selected](#selection) sessions that do not run, which resumes their conversations. It creates none
and fails when the addresses have no session. With `--harness` it creates one at each address that has none on
that harness. Running sessions stay as they are, so it is also the command after a reboot or a crash.

Without `ADDRESS` or `--session` it takes every address, and also starts the delivery runner when the
workspace [manages it](../guides/delivery.md). It resumes paused wakes once every selected session is verified,
and gives each launched session its [startup instructions](../design/architecture.md#startup-instructions).

The report adds `runner`, `{action: kept | started | blocked, reason?}` or null when it was left alone, and
`wakes`, `{paused, resumed, reason?}`. Under "Next" the text says how to open the tmux sessions.

| `action`    | Meaning                                                                                                                      |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `created`   | The launch began a new Claude, Pi, Pi Roam or Vibe conversation                                                              |
| `started`   | The launch resumed the conversation. A new Codex session is `started` too, because its conversation exists before the launch |
| `kept`      | The session ran already                                                                                                      |
| `continued` | A Claude session that an earlier start left outside its working directory went on from there                                 |

`--trust PATH` says that the user agreed that the harnesses of the selected sessions trust exactly this
directory, with any skills and plugins in it. When Claude, Codex or Pi does not trust a directory, `session start`
asks in a terminal, and only `y` or `yes` agrees. Without a terminal the session is not started, and
`directory-not-trusted` gives the command to run once the user agrees. A PATH that no selected session uses is
a usage error. Vibe and Pi Roam ask nothing.

Each launched Claude pane is watched for up to 60 seconds. The kit confirms Claude's development-channels
warning when it names exactly the `coordination-kit` server; any other prompt blocks the session until the
user answers it. A Pi session must prove itself within 30 seconds, and a Vibe session through its
[hook](../guides/run-sessions.md#configure-vibes-identity-hooks).

### session stop

```text
coordination-kit session stop ADDRESS... [--session NAME]... [--harness HARNESS] [--now]
coordination-kit session stop --all [--now]
```

Ends the selected sessions at the same time, in at most about a minute and a half with the default
[`stopTimeoutSeconds`](configuration.md#launch). It waits that long for a running turn, or with `--now` not at
all, then interrupts it. It needs no model turn. The sessions stay registered, and the next start resumes their
conversations. `--all` pauses wakes first, and afterwards stops a managed runner once every project is idle.

| Field         | Value                                                                                     |
| ------------- | ----------------------------------------------------------------------------------------- |
| `state`       | `stopped`, `scheduled`, or `blocked` with a `reason`                                      |
| `action`      | `already-stopped` when the session did not run                                            |
| `endedBy`     | The step that ended the session: `exit`, `sigterm` or `sigkill`, or `archive` for Pi Roam |
| `interrupted` | `true` when a turn still ran and was interrupted                                          |
| `draftLost`   | `true` when Claude's prompt held text that was not submitted                              |

A session with several processes, or with one that cannot be read, is `blocked` and gets no key and no signal.
`runner` has the `action` `stopped`, `already-stopped` or `blocked`, and `runner` and `wakes` are null without
`--all`.

### session restart

```text
coordination-kit session restart ADDRESS... [--session NAME]... [--harness HARNESS] [--now]
coordination-kit session restart --all [--now]
```

Stops the selected sessions and starts the same ones, so that their conversations go on with the installed kit
and the current settings. One that does not run is started too. `--all` also restarts a managed runner. The
report is that of [`session start`](#session-start), with `endedBy`, `interrupted` and `draftLost`. A session
that did not stop is `blocked` and still runs. When the start fails as a whole, the error names the command
that starts the stopped sessions.

### session regroup

```text
coordination-kit session regroup ADDRESS... [--session NAME]... [--harness HARNESS] [--when-idle]
coordination-kit session regroup --all [--when-idle]
```

Puts live sessions under their [group](../design/architecture.md#session-groups) in the Claude or Codex app,
without a launch or a stop. With `--when-idle` it waits up to 10 minutes until each session is idle. It exits 1
when a session is `skipped` or `failed`, or its startup instructions were not sent.

| `action`    | Meaning                                                                                                                                             |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `regrouped` | The group was corrected and verified, or a session outside its working directory was moved there.                                                   |
| `unchanged` | The group is verified, or the session has none or does not run. Nothing was typed or written.                                                       |
| `skipped`   | The session is busy, holds a draft, is in copy mode, shows a dialog, has a pending question or could not be verified. Nothing was typed or written. |
| `failed`    | A step failed. `reason` names the step, the session's directory and how to finish.                                                                  |
| `scheduled` | A detached `session regroup --when-idle` finishes it once the session is idle.                                                                      |

### session instruct

```text
coordination-kit session instruct ADDRESS... [--session NAME]... [--harness HARNESS]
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
installs a tmux hook on the title of each Codex pane that runs it. It verifies the pane, its process and the new
thread, records the thread as [`session rebind`](#session-rebind) does, repairs the thread's name and group,
and sends the new thread its startup instructions.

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

| Code                                               | Meaning                                                                                                                                                                                             |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude-settings-invalid`                          | A Claude settings file that a [launch from the root](../design/architecture.md#working-and-launch-directories) needs is invalid or has an unsupported `SessionStart` hook or `autoMemoryDirectory`. |
| `codex-pane-hook-failed`                           | The hook of [`session observe`](#session-observe) could not be installed. The session runs.                                                                                                         |
| `codex-thread-name-failed`                         | A Codex thread was not named.                                                                                                                                                                       |
| `codex-turn-not-interrupted`                       | A stopped session's turn can still run in the Codex app server.                                                                                                                                     |
| `delivery-check-failed`                            | Delivery Kit's check did not run.                                                                                                                                                                   |
| `delivery-unavailable`                             | Delivery Kit did not describe the runner.                                                                                                                                                           |
| `directory-not-trusted`                            | The harness does not trust a directory, and the user has not agreed to it. The other sessions still start.                                                                                          |
| `group-unverified`                                 | The [group](../design/architecture.md#session-groups) of a live session cannot be verified. The session works.                                                                                      |
| `instructions-not-sent`                            | A session's startup instructions were not sent.                                                                                                                                                     |
| `kit-missing`, `kit-unreadable`, `kit-unsupported` | Delivery is configured, but the root has no Delivery Kit, one whose `package.json` cannot be read, or one outside the accepted versions.                                                            |
| `lead-not-changed`                                 | `project transfer` left the lead as it was.                                                                                                                                                         |
| `notify-address-unknown`                           | An entry of `launch.delivery.notify` is no address of the workspace.                                                                                                                                |
| `pi-roam-unavailable`                              | The Pi Roam server cannot be asked, or reports a state that this version does not know.                                                                                                             |
| `regroup-failed`, `regroup-skipped`                | See [`session regroup`](#session-regroup).                                                                                                                                                          |
| `remote-control-origin-rejected`                   | Remote Control is on, a Claude session launches in the root, and the root's `origin` URL has a path segment named `.git`, which Remote Control refuses.                                             |
| `runner-blocked`                                   | Delivery Kit's runner is blocked.                                                                                                                                                                   |
| `session-blocked`                                  | A session is blocked, or ended right after its launch. The message has the reason and the command that goes on.                                                                                     |
| `session-not-created`                              | An address got no new session.                                                                                                                                                                      |
| `settings-not-applied`                             | A live session runs without a [setting](configuration.md#settings-of-a-live-session).                                                                                                               |
| `tmux-unavailable`                                 | tmux could not be inspected.                                                                                                                                                                        |
| `wake-server-invalid`                              | A session's wake server cannot be configured.                                                                                                                                                       |
| `wakes-not-resumed`                                | Wakes stay paused, because another problem is left to fix first or the resume failed.                                                                                                               |
| `working-directory-missing`                        | A working directory is missing.                                                                                                                                                                     |
| `working-directory-not-reached`                    | A Claude session launched in the root is not in its working directory.                                                                                                                              |
| `working-directory-unsupported`                    | Claude's `/cd` cannot name the directory: at most 200 characters, only letters, digits, `.`, `_`, `+`, `-` and `/`.                                                                                 |

## Wakes

### wake pause

```text
coordination-kit wake pause
```

Waits for every wake in progress to finish, then pauses workspace wakes. The JSON is
`{"schema": 1, "paused": true}`. Messages are still stored while wakes are paused.

### wake resume

```text
coordination-kit wake resume
```

Resumes workspace wakes, then tries a wake for each role with a pending message, also a role with
a pending question. The JSON is
`{"schema": 2, "paused": false, "wakes": [{address, status, inboxPending?}]}`, the roles in name
order. `status` is a [wake status](messages.md#wake-notices), so a guarded wake shows as `refused`;
roles without a wake are left out. `inboxPending`, `{"command": "msg inbox", "count": N}`, is
present when the wake was not accepted and N messages to the role wait unread.

### wake serve

```text
coordination-kit wake serve [--hold-in DIR]...
```

The stdio MCP server a Claude session starts from its MCP configuration. It serves the session
whose conversation, or a conversation it was cleared from, is the launching
`CLAUDE_CODE_SESSION_ID`, and emits one notification per wake of that session. It records its
status in `.coordination-kit/wake/NAME.server.json`, which makes the session count as running. A
process without a Claude session is refused with `session-required`. It reads its wake file every
5 seconds. See [wake server](messages.md#wake-channel). After an
install the server [replaces itself](messages.md#replacement-after-an-install) with the new CLI.
Wakes for a server that has not are refused with `wake-server-stale`; see
[stale wake server](messages.md#stale-wake-server).

`--hold-in` is for a session that starts outside its working directory. While the process that
started the server works in one of the directories, no wake goes out; see
[held wakes](messages.md#held-wakes). `DIR` is an absolute path and need not exist.

### wake stream

```text
coordination-kit wake stream --harness pi|pi-roam --conversation ID [--from ID]...
```

The wake relay of one Pi or Pi Roam session, started by the Pi extension or the Pi Roam plugin
that [harness extension](#harness-extension) names. It serves the registered session with that
harness whose current conversation is `ID`, not one it was cleared from, and prints one JSON line
`{"seq": N, "text": NOTICE}` per wake of it, with the same [notice](messages.md#wake-notices),
coalescing, start and pause rules as [wake serve](#wake-serve). It records the same
[status file](messages.md#channel-status-file), which makes the session count as running, and
[replaces itself](messages.md#replacement-after-an-install) after an install. It ends with exit 0
when its stdin closes, so it ends with the process that started it, and with exit 1 when its
output fails. It reads its wake file every 2 seconds. A noncanonical ID is a usage error. See [Pi wake relay](messages.md#pi-wake-relay).

For `pi`, the relay records its parent, the Pi process, as the session's `frontend`, and refuses
`frontend-unavailable` when it cannot read that process. `--from`, for `pi` only and repeatable,
lists the conversations the same Pi process left by `/new` since it started, resumed or forked,
oldest first. When no session has `ID` or left it, the session with the latest of them moves to
`ID` and appends the conversations it left to `clearedFrom`. Its status file, when a relay wrote
one, must name the same Pi process generation, else `rebind-frontend-mismatch`; none of them
registered is `rebind-source-mismatch`. Either is reported on stderr and the relay goes on.

## Harnesses

### harness extension

```text
coordination-kit harness extension HARNESS
```

`HARNESS` is `pi` or `pi-roam`. Prints the absolute path of the file Pi loads as an extension (`pi`) or of the folder Pi Roam
installs as a plugin (`pi-roam`), inside the installed package. A package without it is
`extension-unavailable`.

## Messages

### msg send

```text
coordination-kit msg send (--to ADDRESS|PROJECT:WORK_ID | --session NAME) [--harness HARNESS] [--from ADDRESS] [--key KEY] (--body TEXT | --body-file FILE) [--link KIND:ID]... [--fyi]
coordination-kit msg send --workspace PATH [--to ADDRESS | --session NAME] [--harness HARNESS] [--key KEY] (--body TEXT | --body-file FILE) [--link KIND:ID]... [--fyi]
```

Stores a message for a role, an item or one session, then attempts its wake.
[Send a message](messages.md#send-a-message) gives who is offered it, sender verification,
[keys](messages.md#message-keys), the exit statuses and the refusal codes;
[messages to another workspace](messages.md#messages-to-another-workspace) covers `--workspace`.

- `--to` takes one role, as [addresses](#addresses) define it, or `PROJECT:WORK_ID` for the role that
  owns the open item. `--session` takes one session of any role, as `session list` prints it. `--to`
  with `--harness` takes the role's session on that harness, and is refused with `session-missing` when it has
  none. The message records `session` and `item`.
- The sender is the calling session's role, the operator at a plain shell, or the address `--from`
  names, which need not be configured or registered: a configured project's address must name one of its
  roles, `PROJECT` alone being its default role, and any other well-formed address except a reserved
  `coordination-kit` one is a declared sender label.
- `--body-file` is read relative to the working directory, or from stdin when it is `-`, and must
  be UTF-8. `--link` values are
  `KIND:ID`, such as `work:ck-0017`; the kind ends at the first `:`. `--fyi` marks a message
  [for information only](messages.md#messages-for-information-only).

Prints the message ID and whether the message woke its recipient or waits for the next inbox
check. The JSON is `{schema, message, duplicate, wake}`.

### msg inbox

```text
coordination-kit msg inbox [--peek]
```

Takes the messages offered to the calling session in one transaction, including those a session
that no longer runs or has left had taken, closes those
[for information only](messages.md#messages-for-information-only), clears a wake that went to it and starts a new wake
failure streak for the role. `--peek` prints the same listing and takes nothing, so a later
`msg inbox` still offers them.

Prints the messages, or one line when there are none:

```text
1 message for dashboard-builder of dashboard/builder

Message 1 of 1
ID: 00000000-0000-4000-8000-000000000001
From: dashboard-reviewer of dashboard/reviewer (verified)
Reply: msg send --session dashboard-reviewer --body TEXT
Sent: 2026-11-04T03:00:00.000Z
Item: dashboard:dash-0017
Links: pr:42, work:dashboard:dash-0017
Body:
    The whole body, each line indented by four spaces.

Other open messages of the role:
00000000-0000-4000-8000-000000000002 from release-runner, taken by dashboard-builder-2

Next, once handled: msg close 00000000-0000-4000-8000-000000000001
```

Only the listing itself has unindented lines, so a body cannot imitate another message. In a body,
CR, VT, FF, NEL, LS and PS become line breaks, and other control characters except the tab print as
`\xNN`, which looks the same as those four characters written in the body; `--format json` has the
exact body. `Item` is the item the message was sent to and `Links` its links. A message from a
registered session of this root reads `From: SESSION of ADDRESS`, or the one name both have, followed
by `Reply: msg send --session SESSION --body TEXT`. A message from a session of another workspace
reads `From: SESSION of ADDRESS in PATH`, followed by `Reply: msg send --workspace PATH --session
SESSION --body TEXT`. A message stored before release 30.2.0 names the role alone in both lines. One
from a session whose role is unknown reads `From: unknown session in PATH` and the reply with `--to
ADDRESS` for a role to name there.

A message for information only is closed by the read, also when the output is then lost.
Until a [store prune](#store-prune), [msg history](#msg-history) still lists it and
[msg show](#msg-show) prints it with its body.

`--format json` prints `{schema, address, session, count, messages, others, next}`: `messages` are the
session's messages with their bodies, `others` the role's other open messages without bodies, each
with `takenBy`, the session that has it, or null. A message for information only has
`fyi: true`. `next` names the first message that is not for information only: `msg close ID` when it is the
only one, `N messages; msg close ID` when there are `N`, null when there is none.

### msg show

```text
coordination-kit msg show ID
```

An unknown ID is `message-unknown`. Prints one message with its body, its first wake and its latest wake diagnostics (`outcome`,
`reason`, `blocker`, `nextAction`) for any caller, a plain shell included, and records nothing.
The text shows the message as `msg inbox` does, with a `State` line that says who has it or how
its recipient gets it, and a `Wake` line with the latest outcome and reason once a wake was tried. The
first wake, blocker and next action are in the JSON.

### msg close

```text
coordination-kit msg close ID...
```

Closes messages, taken or not, in one transaction that writes nothing if any of them fails; the
refusal of several messages names the one that failed as `id`, except an unknown message, whose
`reason` is its ID. An ID given twice counts once. Any session of the message's role, or the
operator, closes it (`recipient-mismatch`). Closing a closed message is a no-op.

Prints `Closed ID` or, for a repeat, `Already closed ID` per message. `--format json` prints
`{schema, message, duplicate}` for one message and `{schema, results}`, in input order, for several.

### msg history

```text
coordination-kit msg history [ADDRESS...] [--since DATE] [--limit N]
```

Prints message event metadata in order, without bodies: which session sent, took or closed each
message, or the role where no session is recorded. In the JSON, `detail.bySession` is the session
that sent or closed it, and `detail.fromSession` one of another workspace. With addresses, it prints
only events touching the roles they name. The address of a project the configuration does not declare
selects the declared `--from` sender it names. `--since` takes a date or a timestamp with a
timezone, as [work list](#work-list) does. `--limit`, 1 to 999999 and 1000 by default, keeps the
newest `N` events. The JSON is `{schema, events, omitted}`, where `omitted` counts the older events
the limit left out; the text's first line names that count.

## Questions

### question open

```text
coordination-kit question open [ID] --title TEXT [--work [PROJECT:]WORK_ID] [--option LABEL]...
```

Records the session role's prompt before the prompt is shown. Choices are optional; when given
there are 1 to 8, each one line of at most 200 characters (`options-invalid` otherwise).
The question records the asking session; a Codex session's question also has `codex` with its
thread. `--work` names the item the answer's decision line belongs to, which must belong to the
session role's project (`work-project-mismatch`). Needs a session.

A pending question holds back no work item. When an item must wait for the answer, block it with
`work block WORK --reason TEXT` and clear it with `work unblock WORK` once the answer is recorded.

### question answer

```text
coordination-kit question answer ID [--work [PROJECT:]WORK_ID] --text TEXT
```

Records the user's exact answer and closes the question; an unknown ID is `question-unknown`. The work item defaults to the question's and must
belong to the question role's project (`work-project-mismatch`). On success it attempts one wake of the
question's role, aimed at the session that asked, else the lead. When an answer fails and the
question stays pending, a refusal line adds `pending: {question, wakeGuard}`, and any other
failure adds a `Hint:` line naming the question and the role whose wakes it withholds.

The JSON is `{schema: 2, question, duplicate, decisionLine, wake}`. `decisionLine` is the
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

Cancels a pending question and attempts one wake of its role.

### question list

```text
coordination-kit question list [ADDRESS...] [--state pending|answered|cancelled]
```

Lists questions in opening order, optionally only those of the projects and roles named, each answered
one with its answer. The JSON is `{schema: 2, questions: [{id, address, session, state, ...}]}`, with `address`
and `session` as in [status](#status).

## Work

A work item is described by its work file on the project's default branch (see
[work files](work-files.md)), which [work new](#work-new) writes. An absent work file is
`work-file-missing`, whose `reason` says when the [summaries](#summaries) on that branch cover the
item; one that is not a regular file, lacks valid front matter or names another ID,
or that Git cannot read, is `work-file-invalid`, whose `reason` names the cause. Writes accept a
session of the item's owner role or the operator (`owner-mismatch`). Each write names the
item, what happened to it and the next command, and says when it changed nothing. Its JSON has
`duplicate`, the item's store `record` and `next`, the next command for the caller or null.

An item is assigned to at most one session, and a session may hold several items. The assignment
belongs to the session while it runs: an item whose session does not run, or has left, is free for
another session of the role to take. Nothing is written when a session stops. A blocked item keeps
its session. Assignments stay in this store; [work sync](#work-sync) does not share them. No command
creates, resets or deletes an item's branch or worktree.

### Sync after a transition

`work new`, `take`, `drop`, `block`, `unblock`, `ready` and `close` add `sync` to their JSON, and their text says when it is not `synced`. It is null when the project does not set [`workSync`](configuration.md#projects-and-roles); the
command then never runs a sync. Otherwise the command runs [work sync](#work-sync) after it records
its change, and `sync` reports the result. A failed sync never undoes the recorded change.

| `sync.status` | Meaning                                                                                              | Exit              |
| ------------- | ---------------------------------------------------------------------------------------------------- | ----------------- |
| `synced`      | The fields of the [work sync](#work-sync) JSON without `schema`.                                     | The command's own |
| `problems`    | The same fields, with conflicting or invalid items.                                                  | 1                 |
| `pending`     | `{code, reason}`: a [transient failure](#sync-failures). The next transition or `work sync` retries. | The command's own |
| `refused`     | `{code, reason}`: any other failure, which a retry repeats.                                          | 1                 |

### work list

```text
coordination-kit work list [TEXT] [--all]
coordination-kit work list [--state open|closed] [--all]
coordination-kit work list --state closed [--since DATE] [--all]
```

Lists the open work of the project holding the working directory, or of every configured project with `--all`
or outside a project's checkout. `projects`, `items` and `complete` cover only the listed projects, in both
formats. In the JSON each item has its project, title, owner, milestone,
`blocked`, `closedAt`, `commit`, `assignee` and `started`. `assignee` is `{session, running}` or
null, where `running` is null when it cannot be told; `started` is true once a session first took
the item. An open item is a work file on the default branch, joined with
its [store work record](store.md), whose milestone is not `done`, `cancelled` or
`superseded`. A store record of a configured project without a work file keeps its item, unless the
[summaries](#summaries) on the default branch cover it. Of a project that is not configured, as after
[project remove](#project-remove), only the started, unfinished records are listed. The JSON is
`{schema, status, match: null, query: null, items, projects, store, complete}`.

With `TEXT`, lists the items, open or closed, whose ID or title matches it: an exact ID first, then
a normalized title, then all query tokens. The JSON is `{schema, status, match, query, items, projects,
store, complete}`, where `status` is `listed`, `match`, `ambiguous`, `no-match` or `unavailable`.

`--state closed` lists the closed items, newest first. `closedAt` is the time the store recorded
the close; an item closed only in its work file has none and lists last. With `--since`, only
items the store closed at or after that time list. `--since` takes a date, read as midnight UTC,
or a timestamp with a timezone, such as `2026-12-17` or `2026-12-17T09:00-05:00`; a time without a
timezone is a usage error. The JSON is `{schema, status, since, items, projects, store,
complete}`, with `since` normalized to UTC (null without `--since`). `--state` is `open` (the
default) or `closed`; `TEXT` takes no `--state`, and `--since` needs
`--state closed`.

The text is a count, then one line per item with its project,
ID, milestone, `blocked`, assignee (marked `stopped` when it does not run) and title, and a closing
line when a project or the store could not be read or when other projects are left out.

`commit` is the released commit [work close](#work-close) recorded for a done item, else null.
`projects` lists each project as `{project, name, path, checkout, roles, status, reason, main}`,
where `main` is the default branch's commit. Several projects may share a checkout. Each checkout is
read at its local [default branch](configuration.md#remote-and-default-branch) with no fetch and no
history walk. The command writes nothing, exits 1 with `status-incomplete` when the store or a
project is unavailable, or, after the output, refuses with the store's own code when a retry cannot
clear it, as [status](#status) does.

#### Milestones

A work-file item takes the first milestone that applies:

1. The store's close: `done`, `superseded` or `cancelled`.
2. `superseded`: front matter `superseded`, or an active work file on the default branch names it in
   `supersedes`.
3. `cancelled` or `done`: the front-matter status.
4. `ready`, then `in-progress`: the store recorded the item ready, or a session took it.
5. `approved`, then `proposed` for `proposed` or any other value.

An open item is `blocked` when its store record has an open block.

### work show

```text
coordination-kit work show WORK
```

The JSON is `{schema, project, id, owner, workFile, record, assignee, previous, branch, worktree}`:
the item's owner, its work file's `{path, status, title}` and its store record, null without one.
The record is `{repository, id, owner, state, parent, children, startedAt,
readyAt, finishedAt, finishedStatus, successors, block, commit, updatedAt}`. A store record whose
work file is no longer on the default branch prints with `workFile: null`; without a record, that
item is `work-file-missing`.

- `assignee`: `{session, harness, conversation, takenAt, running}`, or null when no session has the
  item. `running` is null when it cannot be told; for `work take` by the assignee itself it is true.
- `previous`: the sessions that had the item, oldest first, as `{session, harness, conversation,
takenAt, droppedAt}`. Harness and conversation identify a session, since a name can be reused.
- `branch`: the item's branch, named after its ID, in the project's checkout, or null when it does not
  exist.
- `worktree`: `{path, dirty}` for the worktree on that branch, or null, also when Git lists a
  worktree whose folder is gone; `dirty` is whether it has uncommitted changes.

### work history

```text
coordination-kit work history WORK
```

Prints a work item's store events in order, also once its work file is deleted. An item with neither a
work file nor a store record is `work-file-missing`.

### work new

```text
coordination-kit work new WORK --title TEXT --scope TEXT [--role ROLE] [--ai-review required|off] [--approved REF]
```

Writes the work file of `WORK`, as `[PROJECT:]PREFIX-NNNN`, at `docs/work/<id>.md` under the project's
path, in the caller's Git worktree when it belongs to the project's checkout, else in the checkout,
as [work files](work-files.md#new-items) describes. It writes no other file and commits nothing:
commit the file and land the commit, and the item exists once the file is on the default branch.
The file is
`status: proposed`, or with `--approved REF` `status: approved` and `approved: REF`, such as
`--approved "user, 2026-12-18"`. `--role` takes one role of the item's project, `PROJECT/ROLE`, or `PROJECT`
for its default role; another value is `project-owner-unconfigured`. Without `--role` the item's role
is the project's default role.
`--ai-review` overrides the configured
[AI review](configuration.md#review) for this item. An ID with a work file on the default branch
or in the worktree is `work-file-exists`, and one the store records as work or the
[summaries](#summaries) on the default branch cover is `work-exists`. An invalid index of those
summaries is `summary-index-invalid`.
The JSON is `{schema, project, id, path, status, next, sync}`, where `next` is `work take PROJECT:WORK_ID`, to
run once the file is committed.

A title, scope or approval that holds a home-directory path, a UUID or this machine's host name is
`text-not-public`, because [check](#check) rejects it in a work file. Name an approval by person and
date, not by message ID.

### work take

```text
coordination-kit work take WORK [--parent [PROJECT:]WORK_ID] [--session NAME] [--reassign]
```

Assigns an open item, one whose work file is `proposed` or `approved` (`work-not-open`), to the
calling session. The first take starts the item and approves a proposed one. Taking an item the
session already has writes nothing. `--parent` links
the parent, an item of a configured project whose work file is on its default branch
(`parent-missing`); the item itself or a malformed reference is `parent-invalid`, and another parent
is `parent-conflict`.

An item another session has is `work-taken`, whose `reason` names that session, while that session
runs, and `work-assignee-unknown` when that cannot be told. An item whose session does not run is
taken over, and the session that has an item may give it away with `--session`. `--reassign` takes
it in every case. The session that had it moves to `previous`, and the next `session join` or `role
check` of that session lists the item under `lost`.

`--session NAME` assigns the item to the named session of the owner role, for the operator, a
session of that role or one of the project at `.` (`caller-unauthorized`). A session given an item by
another caller gets one message about it, which `notice` names as `{id, recipient, session}`. An
unknown name is `session-unknown`, and a
session of another role is `owner-mismatch`. The operator without `--session` is `session-required`.

Prints the [work show](#work-show) fields. `next` is the `git worktree add` command that creates
`.worktrees/WORK_ID` on branch `WORK_ID` in the project's checkout when no worktree has that branch,
preceded by `git worktree prune` when Git lists one whose folder is gone, else
the next step of the change, `work review PROJECT:WORK_ID` when [work ready](#work-ready) needs an AI
review and `work ready PROJECT:WORK_ID --summary TEXT --evidence REF` when not.

### work drop

```text
coordination-kit work drop WORK
```

Gives up the item: it keeps its history and state and has no session. Only the session that has it,
or the operator, may (`work-taken` otherwise). An item that no session has writes nothing. `next` is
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
took, else the next step of the change, as for [work take](#work-take).

### work review

```text
coordination-kit work review WORK
coordination-kit work review --instructions
```

Runs the configured [AI review](../guides/ai-review.md) of the checkout `HEAD` against its merge
base with the project's default branch. The working directory must be in a worktree of the project's
checkout, such as `.worktrees/WORK_ID`; elsewhere it refuses with `work-checkout-mismatch`, whose
`reason` names the expected checkout and the actual worktree and branch. The review reads the policy and the item's work file on that
branch. Exits 0 when the review passes, is advisory, or is turned
off by the configuration or the item (`status` `off`). With `findings` or `needs-decision` it
prints the result and exits 1 with nothing on stderr; a provider failure is the transient
`ai-review-provider-failure`, whose `reason` is `REVIEWER: ERROR: CAUSE` for the first failed
report. Each failed report carries that cause as `reason`, such as the end of the reviewer's
stderr with any credentials in a URL removed. A policy that cannot be used is
`ai-review-policy-invalid`, whose `reason` names the cause, such as invalid JSON, a configuration
problem, or a reviewer's `instructions` file that is missing, empty, too large or not a regular file. A missing or
empty scope is `ai-review-scope-unavailable` with its cause. A diff that is empty or over
250,000 characters is `ai-review-diff-unavailable` with its cause. The result's `reviewers` lists each reviewer that ran, with its
`harness` and `model`. A reviewer runs only on the harnesses its `model` object names. When no reviewer
runs, it refuses with `ai-review-no-reviewer` (exit 3). See
[reviewers per harness](../guides/ai-review.md#choose-reviewers-per-harness). `next` is
`work ready PROJECT:WORK_ID --summary TEXT --evidence REF` when the review passed, is advisory or is
off, else null.

`--instructions` prints only the instructions of a reviewer that has none of its own, for an agent
that reviews a change outside a work item. It reads nothing else and runs in any directory. The JSON
is `{schema, instructions}`, with the same text.

### work ready

```text
coordination-kit work ready WORK --summary TEXT --evidence REF [--evidence REF]...
```

Records a started item ready for integration after its required AI review, which refuses with
`ai-review-no-reviewer` when no reviewer runs on the review's harness. Like
[work review](#work-review), it runs in a worktree of the project's checkout
(`work-checkout-mismatch`). `--summary` says what the
candidate does in one line, and each `--evidence` names a check that passed by reference, such as
`ci:run-42` or a URL, without whitespace (`ref-invalid`). The item records both on its
`work.ready` event, which [work history](#work-history) prints. On an item that is already ready, another
summary or other evidence is recorded as a new event, and the same ones again change nothing. An
item taken with `--parent`
notifies the parent item's owner. The item then lands through the forge or a fast-forward push of
the default branch, by the project's own procedure, and [work close](#work-close) closes it, which
`next` names.

### work close

```text
coordination-kit work close WORK [--ci-timeout DURATION]
```

Closes an item as its work file on the project's
[default branch](configuration.md#remote-and-default-branch) says; any other status is
`work-not-done`:

- `done`: once the item is released, as below. The close records the released commit, which
  [work list](#work-list) and [work show](#work-show) report as `commit`.
- `superseded`: when a successor on that branch names it (`successor-missing` otherwise).
- `cancelled`: at once.

An item is released when all of these hold:

1. A commit on the default branch set the work file to `done` (`work-merge-unobserved` otherwise).
   The newest one is the released commit.
2. The remote's default branch has that commit (`work-not-pushed` otherwise). A checkout without a
   remote skips this.
3. Every [CI](configuration.md#ci) run on that commit passed. GitHub's check runs and commit statuses
   count, and the latest run of each name decides. A check run passes with `success` or `skipped`,
   and a status with `success`. A remote that names no forge has nothing to wait for.

While a run is still running, the command reads the forge every 30 seconds for up to `--ci-timeout`,
a [duration](#durations): `30m` by default, at most `24h`, and `0` reads once.

- A commit has a complete result when it has runs and none was cancelled, or when one failed. A
  commit with a run in progress is waited for, also when another run was cancelled.
- When the released commit has no complete result, as when a push of several commits ran CI only on its
  last one or a newer push cancelled its runs, the first of the next 20 commits on the remote's
  default branch that has one or still runs decides. A Git failure listing those commits is the
  transient `project-git-failed`.
- When runs were cancelled and no later commit decides, the item stays open until the runs are rerun
  or a later commit passes.
- When none of them has runs, the item stays pending until 120 seconds of the wait have passed, so
  the forge can register its runs, and then passes. With `--ci-timeout 0` it passes at once, and with
  a timeout under `2m` it stays pending.
- Three failed forge reads in a row, or a failed one at the end of the wait, are the transient
  `forge-request-failed`, whose `reason` says to check that `gh` is logged in and can read the
  repository.

When a run failed, was cancelled without a deciding later commit, or still runs at the end of the
wait, the item stays open and the command exits 1. In the JSON, `commit` is then the released
commit, `ci` is `{sha, state, runs}` with the commit whose runs decided, `failed`, `cancelled` or
`pending`, and each run's `name` and `state`, and `next` repeats the command.

After the close, `next` is the Git command that removes the item's worktree and branch, or null when the item has no
branch. The kit never runs it, and Git refuses it for uncommitted changes or an unmerged branch.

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

`conflicts` and `invalid` exit 1 when nonempty, with nothing on stderr; the other items synced.

A work item exists only while its work file is on the default branch: sync neither publishes nor
imports an item without one, and does not report it. A published item stays published, and a
clone imports it once its default branch has the file. A published item that breaks the current
journal rules, such as one whose ID is not a work ID, stays published as it is and takes no part
in the sync.

#### Sync conflicts

Entries match by store key: an item has one start and one close and shares only its first `ready`,
and its other entries match by content. An item is in conflict when:

- each side added entries the other lacks since this clone last synced;
- the sides hold a different start or close, and this clone has not yet synced the published one; or
- the published item dropped an entry this clone saw published.

A conflicting item keeps its local form, which is not published, and imports nothing. It stays in
`conflicts` on every sync until `--resolve ID=local|published`, repeatable, settles it:

- `local` publishes the local form in place of the published one. Another clone that saw the
  published form then reports the item as a conflict.
- `published` imports the published entries the local item lacks, appended as new local entries;
  a start or close the store already holds stays. The local entries the published item lacks
  stay and are published with it.

`--resolve` names only items the cursor holds as conflicts; any other ID refuses with
`work-resolve-unneeded`, whose `reason` names it, before any Git work. A resolved item stays held
until the sync that applies it publishes: a sync that fails after applying it reports the item as
a conflict again, and the next `--resolve` applies it again. A resolution whose item's work file on
the default branch does not match is not applied.

#### Fresh journal branch

The clone's cursor, `.coordination-kit/work-sync-<hash>.json`, records the tip it last saw and, as
`conflicts`, the items that stay conflicts until resolved. A tip this clone no longer holds, even
after the fetch, counts as no tip: the sync runs as a first sync.

When the cursor records a tip and the branch was deleted or renamed since, the sync starts a fresh
branch from the local items. Its root commit records the previous tip in a
`Coordination-Kit-Previous-Tip: <sha>` trailer. Another clone whose cursor has that tip, or an
earlier one that it contains, follows the fresh branch and publishes its local items on it. The old
journal still says which published entries that clone saw.

#### Sync failures

A retry clears these transient failures, which exit 1:

- `work-remote-unreachable`: a fetch or push could not reach the remote, such as an unresolvable
  host, a refused, reset, closed or timed-out connection, an unreachable network, an HTTP 5xx
  response or a transfer cut short.
- `work-push-unconfirmed`: the branch kept moving through three attempts to fetch, reconcile and push.
- `work-sync-busy` and `journal-busy`: another process holds the project's sync lock or the store.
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

- `--before` takes a date or a timestamp with a timezone and selects what closed before it.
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
  title of the summary. A URL of another revision than the default branch stays;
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
