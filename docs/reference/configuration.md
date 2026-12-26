# Configuration

The root's committed `coordination-kit.json` and where the kit keeps mutable state.

Configuration never holds secret values. Use the operator's existing authentication and credential
references.

## The configuration file

`coordination-kit.json` sits at the [root](commands.md#root) of the workspace. [`init`](commands.md#init)
creates it, and [`project add`](commands.md#project-add) and [`role add`](commands.md#role-add) change it. A
workspace with one project and one with many use the same file, schema 4.

```json
{
  "schema": 4,
  "projects": {
    "dashboard": {
      "name": "Dashboard",
      "short": "dash",
      "path": ".",
      "roles": ["build", "review"],
      "defaultRole": "build"
    },
    "shop": { "path": "../shop" }
  },
  "launch": { "mode": "auto", "harnesses": { "claude": { "remoteControl": true } } }
}
```

| Key                | Required | Value                                                                                                         |
| ------------------ | -------- | ------------------------------------------------------------------------------------------------------------- |
| `schema`           | Yes      | `4`.                                                                                                          |
| `projects`         | Yes      | At least one project; see [projects and roles](#projects-and-roles).                                          |
| `instructionsRoot` | No       | The directory holding project and role instructions, default `docs/roles`; see [instructions](#instructions). |
| `launch`           | No       | How sessions run in tmux, and the delivery runner; see [launch](#launch).                                     |
| `review`           | No       | The AI review stage for work items; see [review](#review).                                                    |

Unknown keys, and keys whose names look like secrets, are refused. Each problem is reported with
its JSON pointer.

### Remote and default branch

Each project's checkout has one Git remote, or none when it stays local. The remote publishes the default branch, names the
[forge](#ci) repository and carries the [work journal](work-files.md#journal-branch).
The default branch, the branch work items land on, is the one `refs/remotes/<remote>/HEAD` names.

| Checkout                      | Default branch | [check](commands.md#check) problem                             |
| ----------------------------- | -------------- | -------------------------------------------------------------- |
| One remote with a HEAD ref    | Its target     | None                                                           |
| One remote without a HEAD ref | `main`         | `branch-unresolved`: run `git remote set-head <remote> --auto` |
| No remote                     | `main`         | `remote-missing`, a warning                                    |
| Several remotes               | `main`         | `remote-ambiguous`, naming the remotes without their URLs      |

A clone of a non-empty remote has its HEAD ref; a clone of an empty remote, or a checkout whose
remote was added later, needs `set-head`.
`status`, `work`, AI review and [session list](commands.md#session-list) use the same branch.
[work sync](commands.md#work-sync) refuses a checkout without a remote with `remote-missing` and
one with several with `remote-ambiguous`. [work close](commands.md#work-close) skips the push
check in both cases; for a `done` item it then has no CI to wait for without a remote, and refuses
several remotes with `remote-ambiguous`.

## Projects and roles

A project has its own work files. Its key in `projects` is the project ID. The
[model](../design/architecture.md#model) shows how projects, roles and sessions relate.

- `path` (required): the project's directory relative to the root, inside some Git checkout. Several
  projects may share a checkout. The project at `"."` holds the workspace. It receives
  [wake failure reports](#wake-failure-reports).
- `name`: display name of at most 32 letters, digits, spaces, `.`, `_` and `-`, starting with a
  letter or digit. Defaults to the project ID. `session list` reports it.
- `short`: a slug of at most eight characters, which starts the session names of a project with several
  roles, such as `dash-build`. It is not an address. Defaults to the project ID, of any length. Two projects
  may not share one, and a project's `short` may not be another project's ID (`config-invalid`).
- `roles`: two or more role names. Omit it for a project whose one role covers all of it.
- `defaultRole`: one of `roles`, required with `roles`. `msg send --to PROJECT`, `session join PROJECT` and
  [work new](commands.md#work-new) without `--role` use it.
- `instructionsRoot`: the directory holding this project's [instructions](#instructions), relative to
  the root. It overrides the top-level `instructionsRoot` for this project.
- `summaries`: the size limits of the project's [topic summaries](work-files.md#summaries), in units of
  1024 bytes: `maxFileKB` for one summary, default 10, and `maxTotalKB` for all of them without the
  index, default 100. Both are positive integers, and `maxFileKB` may not exceed `maxTotalKB`.
- `workSync`: `true` lets [work sync](commands.md#work-sync) share the project's work on its
  [journal branch](work-files.md#journal-branch). Default `false`.

The address of a role is `PROJECT` in a project without `roles`, and `PROJECT/ROLE` in one with them. These are the
addresses of the [registry](registry.md); `PROJECT` as an [address](commands.md#addresses) also targets every
role of the project.

No command turns a project with several roles back into one without. After removing `roles` by hand, with the
project's sessions stopped, change the `address` of its sessions in `.coordination-kit/registry.json` from
`PROJECT/ROLE` to `PROJECT`. Until then every command that reads the registry refuses with
`registry-role-unconfigured`.

Project IDs and role names are slugs: lowercase letters, digits, dashes and underscores, starting
with a letter or digit, at most 64 characters (`^[a-z0-9][a-z0-9_-]{0,63}$`). A slash, whitespace,
an uppercase letter or a leading dash or underscore is refused with an error naming the value.

The addresses `coordination-kit/operator` and `coordination-kit/watchdog` are reserved: no project may
declare, bind or send as them. A plain shell writes as the
[operator](commands.md#identity), and the watchdog sends the store's own reports. A project with the
ID `coordination-kit` keeps its default role, addressed as `coordination-kit`.

### Working directories

Every role works in its project's directory, the project's `path` resolved against the root, in the project's
primary checkout on its [default branch](#remote-and-default-branch). The roles of a project share it. A session
edits there only to integrate, fast-forward only, and for bookkeeping. Every other change is made in a
worktree at `<project checkout>/.worktrees/<work-id>`, on a branch `<work-id>` from the default branch.
[session list](commands.md#session-list) reports the directory as each role's `cwd`.

### Instructions

Instructions are free Markdown that describes what a role is responsible for. Coordination Kit passes them
to each session at its start and imposes no schema. An instructions root holds the files directly. It is the
project's own `instructionsRoot`, else the top-level one, else `docs/roles` at the root:

- `<role>.md`: the instructions of one role. Each role in `roles` must have its own. `init`, `project add` and
  `role add` create the file for you to fill in, for a project outside the root in its own `docs/roles`.
- `<project id>.md`: optional project instructions, for every role of the project. A session gets them before those of
  its role. They are the only ones of a project without `roles`.

[check](commands.md#check) reports a role without its file as `instructions-missing`, and one whose file is
also a project's as `instructions-name-conflict`. [session list](commands.md#session-list) reports the absolute
path of each file, or null.

### One workspace per project

A project belongs to exactly one workspace. The checkout of a project outside the root's names its workspace in
the private file `.coordination-kit/workspace.json`, `{"root", "schema": 1}`, with the root relative to the
checkout, so commands work there [without `--root`](commands.md#root). `init` and `project add` write the file
and add `/.coordination-kit/` to the checkout's `.git/info/exclude`. The link counts only while the workspace
lists the checkout.

[check](commands.md#check) reports a missing or wrong link as `link-invalid`, which `init` in the root
repairs, one whose workspace cannot be read as `workspace-unknown`, and a checkout of two workspaces, or a
project outside the root with a `coordination-kit.json` of its own, as `project-root-conflict`. To bring a project over
from another workspace, use [`project add --move`](commands.md#projects-of-another-workspace).

## Launch

`launch` says how [sessions run in tmux](../guides/run-sessions.md) and what the workspace does with
[Delivery Kit](../guides/delivery.md). The key and each key in it are optional.

| Key                              | Default                   | Meaning                                                                                |
| -------------------------------- | ------------------------- | -------------------------------------------------------------------------------------- |
| `mode`                           | `auto`                    | The [permission mode](#permission-mode) of Claude, Codex and Vibe: `auto` or `bypass`. |
| `tmuxSessionSuffix`              | The root's directory name | The tmux sessions `claude-SUFFIX`, `codex-SUFFIX`, `vibe-SUFFIX` and `pi-SUFFIX`.      |
| `stopTimeoutSeconds`             | `60`                      | How long a stop waits for a running turn before it interrupts it, from 0 to 3600.      |
| `harnesses.claude.remoteControl` | `false`                   | `true` launches Claude with `--remote-control NAME`.                                   |
| `harnesses.pi-roam.server`       | `default`                 | The [Pi Roam server](../guides/run-sessions.md#set-up-pi-roam) that has the sessions.  |
| `delivery.managed`               | `false`                   | `true` when `session start` and `session stop --all` also run the delivery runner.     |
| `delivery.notify`                | `[]`                      | Distinct addresses that also get the runner's reports.                                 |

- `tmuxSessionSuffix` has letters, digits, hyphens and underscores, and starts with a letter or digit. In the
  root's directory name every other character becomes a hyphen; when that gives no valid name, the suffix is
  `workspace`.
- A Pi Roam server serves one workspace, because its plugin belongs to one root. Its name has lower-case
  letters, digits, `-` and `_`.
- Set the Claude model in Claude's own settings, and Codex Remote Control on the Codex app-server daemon,
  which serves every Codex session of the machine.

### Permission mode

| Mode     | Claude                           | Codex                                        | Vibe                              |
| -------- | -------------------------------- | -------------------------------------------- | --------------------------------- |
| `auto`   | `--permission-mode auto`         | `--approve-for-me`                           | `--approval-policy smart-approve` |
| `bypass` | `--dangerously-skip-permissions` | `--dangerously-bypass-approvals-and-sandbox` | `--approval-policy auto-approve`  |

`auto` routes permission requests through the harness's automatic review, and Codex keeps its
workspace-write sandbox. `bypass` disables the prompts, and for Codex also the sandbox, so the session runs
every command without confirmation. Pi and Pi Roam have no permission prompts, so their sessions always run
in `bypass`.

### Settings of a live session

`mode` and `remoteControl` apply when a session launches. A live session that runs without one of them, as
its command line shows, is kept and never restarted by itself: `status` and `session instruct` report
`settings-not-applied` with the `session restart` that applies the setting, and `session start` reports the
session as blocked and keeps a wake pause.

## Wake failure reports

[Wake failure reports](store.md#wake-failure-reports) from `coordination-kit/watchdog` go to the
default role of the project at `.`: its only role, or its `defaultRole`. Nothing configures the recipient.
Without exactly one project at `.`, or when the registry does not bind that role, no report is sent.

## Review

The optional `review` array holds at most one stage, the AI review. An absent field or `[]`
disables review. [AI review](../guides/ai-review.md#configure-a-review) has an example. Any other
stage is `config-invalid`: the project merges by its own procedure, and
[work close](commands.md#work-close) closes an item once its commit is on the default branch and
every CI run passed.

The AI stage, `{"type": "ai", ...}`, runs before an item is ready. `type`, `maxRounds` and
`reviewers` are required; the Boolean keys are optional and default to `false`.

| Key            | Value                                                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `runByDefault` | `true` reviews every item; `false` reviews only items that opt in. An item's `ai-review: required` or `off` overrides it. |
| `blockOnFail`  | `true` refuses ready while findings remain after the last round; `false` records them and allows ready.                   |
| `maxRounds`    | 1 to 5 review and repair rounds.                                                                                          |
| `reviewers`    | One to eight `{name, model, instructions}` entries with unique names.                                                     |

- `model` is an object naming a model for `codex`, `claude` or both, at least one. The reviewer
  runs only when the review's harness is one it names, and a review whose harness no reviewer
  names is refused with `ai-review-no-reviewer`. A string `model` is `config-invalid`.
- `instructions` is optional: a file tracked in the project's checkout, relative to its root, such as
  `docs/review/security.md`. Without it the reviewer follows the instructions that
  [`work review --instructions`](commands.md#work-review) prints.

## CI

[work close](commands.md#work-close) waits for every CI run the forge reports on the released
commit and requires each to pass. There is nothing to configure.

The forge is GitHub: each checkout's remote URL names an `OWNER/REPO` repository on `github.com`.
A checkout without a remote, or whose remote names no GitHub repository, has no CI to wait for.
`gh` must be authenticated by the operator.

## State

The state directory is `.coordination-kit/` at the root, ignored by Git. One root has one journal.

Besides tracked files, Coordination Kit leaves these in a checkout:

- `.coordination-kit/` at the root, beside any other kit's `.<kit>/` folder. Git must ignore it:
  the store refuses an unignored state directory with `state-not-ignored`. The `/.*-kit/` pattern
  in `.gitignore` ignores every kit's folder. The kit never writes `.gitignore`; add the pattern yourself.
- `.coordination-kit/workspace.json` in the checkout of each project outside the root's; see
  [one workspace per project](#one-workspace-per-project).
- `.worktrees/<work-id>/` at each project's checkout root, an item's worker worktree. [init](commands.md#init)
  adds `/.worktrees/` to the `.git/info/exclude` of each checkout.

| Location                                                     | Git     | Content                                                                              |
| ------------------------------------------------------------ | ------- | ------------------------------------------------------------------------------------ |
| `coordination-kit.json`, `package.json`, `package-lock.json` | Tracked | The configuration, and the kit pin for npm installs.                                 |
| `<project path>/docs/work/`                                  | Tracked | Work files and decision lines.                                                       |
| `registry.json`, `registry.lock`                             | Ignored | Sessions.                                                                            |
| `coordination/`                                              | Ignored | The [journal](store.md) and its writer lock.                                         |
| `wake/`                                                      | Ignored | [Wake files](messages.md#wake-files) and channel status files.                       |
| `workspace-wakes-paused.json`, `work-sync-*.json`            | Ignored | The [wake pause](commands.md#wake-pause) marker and work sync cursors.               |
| `init.lock`, `workspace-wakes.lock`, `work-sync.lock`        | Ignored | Locks of `init`, the wake pause and `work sync`.                                     |
| `launch/`                                                    | Ignored | Startup instructions, launch files and the output of detached commands.              |
| `project-move.json`                                          | Ignored | The plan of a [project move](commands.md#projects-of-another-workspace) in progress. |
| `moved/`                                                     | Ignored | The configuration of a workspace whose projects all moved, to read its history.      |
| `artifacts/`                                                 | Ignored | Evidence files work may cite; Coordination Kit neither writes nor reads them.        |

[AI review](#review) keeps its reports and lock outside the state directory, in each project
checkout's Git common directory under `coordination-kit/ai-work-review/`, one directory per work
ID.

```text
workspace/
  .gitignore, coordination-kit.json, package.json, package-lock.json  tracked
  node_modules/                                  ignored dependency install
  .coordination-kit/                             ignored
    registry.json, registry.lock
    coordination/
    wake/
  other-kit.json, .other-kit/                    another tool's configuration and state
dashboard/
  docs/work/                                     tracked
```

Registry files use durable file replacement, and locks use `flock(1)`.

### Kit state

Coordination Kit keeps its configuration in `<root>/coordination-kit.json` and its state in
`<root>/.coordination-kit/`. Another tool that shares the root keeps its own in the sibling
`<root>/<tool>.json` and `<root>/.<tool>/`, finds the root through the `root` that
[session list](commands.md#session-list) reports, and keeps any per-project state inside its folder.
Coordination Kit reports no other tool's folder and creates, reads or moves nothing in it.

See the [project configuration example](https://github.com/andornaut/coordination-kit/blob/main/examples/project-config.json)
and the [workspace example](https://github.com/andornaut/coordination-kit/blob/main/examples/config.json).
