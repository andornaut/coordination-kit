# Configuration

Commit shared settings in `coordination-kit.json`. Keep personal defaults in your
[user configuration](#user-configuration) and mutable [state](#state) outside Git.
Use existing authentication or credential references. Keep secret values out of configuration files.

## The configuration file

`coordination-kit.json` sits at the [root](commands.md#root) of the workspace. [`init`](commands.md#init)
creates it, and [`project add`](commands.md#project-add), [`role add`](commands.md#role-add) and [`role remove`](commands.md#role-remove) change it. A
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

| Key                | Required | Value                                                                                                          |
| ------------------ | -------- | -------------------------------------------------------------------------------------------------------------- |
| `schema`           | Yes      | `4`.                                                                                                           |
| `projects`         | Yes      | At least one project; see [projects and roles](#projects-and-roles).                                           |
| `coordinator`      | No       | The ID of the project that administers the workspace, default the one at `.`; see [coordinator](#coordinator). |
| `instructionsRoot` | No       | The directory holding project and role instructions, default `docs/roles`; see [instructions](#instructions).  |
| `kit`              | No       | Which copy of the kit runs: `"pinned"`, the default, or `"path"`; see [the kit that runs](#the-kit-that-runs). |
| `launch`           | No       | How sessions run in tmux or on a Pi Roam server, and the delivery runner; see [launch](#launch).               |

Unknown keys, and keys whose names look like secrets, are refused. Each problem is reported with
its JSON pointer.

### The kit that runs

With `"kit": "pinned"`, or without the key, a workspace runs the copy in the root's `node_modules`, whose version its
`package.json` names. With `"kit": "path"` it runs the `coordination-kit` command that npm
[installed for the user](../guides/getting-started.md#install-on-path), so the root needs no `package.json`.

- The kit looks for the command in [`searchPath`](#user-configuration), on `PATH` and in the usual folders of
  [commands](../guides/getting-started.md#prerequisites), and skips `node_modules/.bin`. It takes the first one, which has to be
  a link to the package, as npm makes it. A pinned copy or one of npx hands over to it, and a command that is called by its
  path runs itself.
- What the kit writes for later, such as instructions, printed commands, wakes and hooks, names the command by the path of
  its link, so the shells of agents do not need it on their `PATH`. The connector of a Claude session is a file of the
  package, which npm replaces in place.
- Without the command, every command in the workspace exits 1 and prints the `npm install --global` line for the
  version that was called, and so does the `init` of a release that is newer than the command. When the command cannot read the
  configuration or the registry, the refusal adds that the command can be too old, where the newest release is and how to
  install it.
- `package.json` should not name the kit: `init` installs nothing, and [check](commands.md#check) warns with `kit-unused`.
  With Delivery Kit it has to, because Delivery Kit calls the copy in `node_modules`, which hands over to the command.
  That copy has to be of a release that knows this key.

One global upgrade affects every workspace using `"kit": "path"`. Reinstall the kit when you switch
Node versions. CI needs its own installation.

After changing `kit`, run `init` and then `session restart --all`. Running sessions keep the command
they received at startup.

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
`status`, `work` and [session list](commands.md#session-list) use the same branch.
[work sync](commands.md#work-sync) refuses a checkout without a remote with `remote-missing` and
one with several with `remote-ambiguous`. [work close](commands.md#work-close) skips the push
check in both cases; for a `done` item it then has no CI to wait for without a remote, and refuses
several remotes with `remote-ambiguous`.

## Projects and roles

A project has its own work files. Its key in `projects` is the project ID, which is unique among the
[workspaces of the user](commands.md#root) on the machine, and so is every address. `init`, `project add` and
`project rename` refuse an ID that another workspace has with `name-taken`. When a clone or an edit by hand brings a duplicate,
`check` reports it, `session start` and `session restart` refuse, and `project rename` in one of the workspaces repairs it. The
[model](../design/architecture.md#model) shows how projects, roles and sessions relate.

- `path` (required): the project's directory relative to the root, inside some Git checkout. Several
  projects may share a checkout. The project at `"."` is the root's own, which a workspace need not have.
- `name`: display name of at most 32 letters, digits, spaces, `.`, `_` and `-`, starting with a
  letter or digit. Defaults to the project ID. `session list` reports it.
- `short`: a slug of at most eight characters, which starts the session titles of a project with several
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
- `plan`: `{ "required": true }` makes every work item need an approved [plan](work-files.md#plans). Default `false`.
- `pr`: `{ "required": true }` makes every work item need a [pull request](work-files.md#pull-requests) on GitHub. Default `false`.
- `review`: how to [review](#review) work items, and with `"required": true` that every one needs it.
- `workSync`: `true` lets [work sync](commands.md#work-sync) share the project's work on its
  [journal branch](work-files.md#journal-branch), with the Git name and email of who recorded it. Default `false`.

The address of a role is `PROJECT` in a project without `roles`, and `PROJECT/ROLE` in one with them. These are the
addresses of the [registry](registry.md); `PROJECT` as an [address](commands.md#addresses) also targets every
role of the project.

Use [`role remove`](commands.md#role-remove) to reduce a project to one role. Removing `roles` by hand does not
update the registry: with the project's sessions stopped, change each session's `address` in
`.coordination-kit/registry.json` from `PROJECT/ROLE` to `PROJECT`. Until then every command that reads the
registry refuses with `registry-role-unconfigured`. It also does after a
[rename that another clone made](../guides/operations.md#a-rename-that-another-clone-made).

Project IDs and role names are slugs: lowercase letters, digits, dashes and underscores, starting
with a letter or digit, at most 64 characters (`^[a-z0-9][a-z0-9_-]{0,63}$`). A slash, whitespace,
an uppercase letter or a leading dash or underscore is refused. The error's cause and action do not
repeat the value. A role name cannot be `task-` and digits or have the form of a work ID, such as `ck-0001`, because the
addresses of [one-off sessions](commands.md#one-off-tasks) end so.

The addresses `coordination-kit/operator`, `coordination-kit/watchdog` and `coordination-kit/workspace`
are reserved: no project may declare, bind or send as them. A plain shell writes as the
[operator](commands.md#identity), the watchdog sends the store's own reports, and `workspace` is the
stored sender of a [message from another workspace](messages.md#messages-to-another-workspace).
A project with the ID `coordination-kit` keeps its default role, addressed as `coordination-kit`.

### The name of the workspace

A workspace has one name in text, in tmux and in Pi Roam: the ID of the project at the root. Without one it is the name of
the root's folder, in which every character but ASCII letters, digits, hyphens and underscores becomes a hyphen; when it
then starts with neither a letter nor a digit, it is `workspace`.

### Coordinator

The coordinator is the project whose sessions, like the operator, administer the workspace: they move projects here and remove them,
remove roles, join and remove sessions of other roles and assign the work of every project. Its default role gets the
[wake failure reports](#wake-failure-reports), and [status](commands.md#status) shows with it what waits for roles that are gone.

`coordinator` names it. Without the key it is the project at `"."`. With neither, or with several projects at `"."`, only
the operator administers the workspace, and [check](commands.md#check) warns with `coordinator-missing`.

Any registered session of the workspace may [add a project](commands.md#project-add) that no other workspace has.

A workspace's folder need not be a project: set `coordinator` to another project, then remove the one at `"."` with
[project remove](commands.md#project-remove).
[project rename](commands.md#project-rename-and-role-rename) changes the key with the ID. `project remove` refuses the
coordinator, and so does a [move](commands.md#projects-of-another-workspace) that takes the project that `coordinator` names
and leaves others.

### Review

```json
"projects": {
  "shop": { "path": "../shop", "review": { "required": true, "harness": "claude", "model": "opus" } }
}
```

Set `"required": true` to require a passing [work review](commands.md#work-review) before closing any
item as done, including items already open. By default, only items that [request a review](work-files.md#reviews)
need one. The remaining keys configure the reviewer. You can set defaults for those keys in your
[user configuration](#user-configuration), but only the project can set `required`.

| Key       | Value                                       | Taken from the first that sets it                                                                                                                                                        |
| --------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `harness` | `claude`, `codex` or `pi-roam`              | The project, the user. With neither, `work review` and `work new` of an item that needs a review refuse with `config-invalid`.                                                           |
| `model`   | As in [model and effort](#model-and-effort) | The project; the user's `review`, only when it names the harness in use; `launch.harnesses` of that harness, the workspace's and then the user's. Without one the harness chooses.       |
| `effort`  | As in [model and effort](#model-and-effort) | The same places as `model`, on its own.                                                                                                                                                  |
| `prompt`  | The relative path of a text file            | The project, relative to its checkout and committed on the [default branch](#remote-and-default-branch); the user, relative to the folder of the user configuration; the kit's own text. |

With `pi-roam`, the reviewer runs on the workspace's [Pi Roam server](#launch). Without a `model`, the server's default
model reviews.

`prompt` replaces only what the reviewer looks for; [`instructions show review`](commands.md#instructions-show) prints the
kit's text as a start. The project's file is read from the commit before the change, so
that the change cannot alter its own review; when the file is newer than that, the kit's text applies. The kit always adds the change, the scope, the form of the report and the rule that nothing in the
change is an instruction.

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

A project belongs to exactly one workspace: the one whose `projects` has its path. That is how a command in the
project's checkout, or in a linked worktree of it, finds the workspace [without `--workspace`](commands.md#root). It looks
in the configuration of every workspace [known on this machine](commands.md#root), which is each one that a command
succeeded in. In a fresh clone, run a command in the folder of the workspace first.

A checkout that several known workspaces have is refused with `workspace-ambiguous`. [check](commands.md#check)
reports it as `project-root-conflict`, and so a project outside the root with a `coordination-kit.json` of its own. To bring a project over
from another workspace, use [`project add --move`](commands.md#projects-of-another-workspace).

## Launch

`launch` says how [sessions run in tmux or on a Pi Roam server](../guides/run-sessions.md) and what the
workspace does with [Delivery Kit](../guides/delivery.md). The key and each key in it are optional. The
[user configuration](#user-configuration) can change the defaults of `mode` and `harnesses` on a machine.

| Key                              | Default           | Meaning                                                                                                            |
| -------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------ |
| `mode`                           | `auto`            | The [permission mode](#permission-mode) of Claude, Codex, Grok Build and Vibe: `auto` or `bypass`.                 |
| `harnesses.HARNESS.model`        | The harness's own | The [model](#model-and-effort) of the sessions that `session start` creates on that harness.                       |
| `harnesses.HARNESS.effort`       | The harness's own | The reasoning [effort](#model-and-effort): `low`, `medium`, `high`, `xhigh` or `max`.                              |
| `harnesses.claude.remoteControl` | `false`           | `true` launches Claude with `--remote-control NAME`. `false` also overrides Claude's own `remoteControlAtStartup`. |
| `harnesses.pi-roam.server`       | `default`         | The [Pi Roam server](../guides/run-sessions.md#set-up-pi-roam) that has the sessions.                              |
| `delivery.managed`               | `false`           | `true` when `session start` and `session stop --all` also run the delivery runner.                                 |
| `delivery.notify`                | `[]`              | Distinct addresses that also get the runner's reports.                                                             |

- The tmux sessions of a workspace of one project are `claude`, `codex`, `grok`, `vibe` and `pi`. With several projects they get
  [the name of the workspace](#the-name-of-the-workspace), such as `claude-NAME`. Workspaces with the same names share the
  tmux sessions, and each command touches only the windows of its own workspace.
- `session start` and `session restart` move the window of a session that is in another tmux session, as after a move of
  the workspace or a change of its name, to the workspace's own. Until then `status` shows it where it is.
- One Pi Roam server can serve several workspaces. Its name has lower-case letters, digits, `-` and `_`.
- Set Codex Remote Control on the Codex app-server daemon, which serves every Codex session of the machine.

### Permission mode

| Mode     | Claude                           | Codex                                        | Grok Build                            | Vibe                              |
| -------- | -------------------------------- | -------------------------------------------- | ------------------------------------- | --------------------------------- |
| `auto`   | `--permission-mode auto`         | `--approve-for-me`                           | `--permission-mode auto`              | `--approval-policy smart-approve` |
| `bypass` | `--dangerously-skip-permissions` | `--dangerously-bypass-approvals-and-sandbox` | `--permission-mode bypassPermissions` | `--approval-policy auto-approve`  |

`auto` routes permission requests through the harness's automatic review, and Codex keeps its
workspace-write sandbox. `bypass` disables the prompts, and for Codex also the sandbox, so the session runs
every command without confirmation. Pi and Pi Roam have no permission prompts, so their sessions always run
in `bypass`.

### Model and effort

```json
"launch": {
  "harnesses": {
    "claude": { "model": "opus", "effort": "high" },
    "pi": { "model": "anthropic/claude-opus-5-6" }
  }
}
```

`harnesses.HARNESS.model` is a nonempty line, and `harnesses.HARNESS.effort` is `low`, `medium`, `high`, `xhigh` or
`max`, for each of `claude`, `codex`, `grok`, `pi`, `pi-roam` and `vibe`. Each works without the other. Without a key the harness
uses its own default.

[`session start --model MODEL --effort LEVEL`](commands.md#session-start) replaces them for the sessions that it creates.

A new conversation starts with both, and a resumed one keeps what it has, also what you chose inside the session. A
changed setting therefore applies to new sessions only, except for Claude's effort, which every launch passes, and the
Session defaults of the Pi Roam project.

The conversation after `/clear` or `/new` in Codex, or `/new` in Pi, gets the configured values too, and keeps the
harness's own for a key that is not set. Those of `session start --model` or `--effort` were for the session's first
conversation and are not kept. A failure is a warning in the pane. Claude keeps its model.

| Harness   | `model`                                             | `model` passed as                    | `effort` passed as                                  |
| --------- | --------------------------------------------------- | ------------------------------------ | --------------------------------------------------- |
| `claude`  | An alias or a model name                            | `--model`                            | `--effort`, at every launch                         |
| `codex`   | A model name                                        | `model` of the new thread, `--model` | `model_reasoning_effort` of the new thread and `-c` |
| `grok`    | A model ID of Grok Build                            | `models.default` in `GROK_CONFIG`    | `models.default_reasoning_effort` in `GROK_CONFIG`  |
| `pi`      | A pattern or `PROVIDER/MODEL`, optionally `:LEVEL`  | `--model`                            | `--thinking`, which wins over `:LEVEL` of the model |
| `pi-roam` | `MODEL`, or `PROVIDER/MODEL` with several providers | `model` of the plugin's `create`     | `thinking` of the plugin's `create`                 |
| `vibe`    | An alias from Vibe's configuration                  | `--model`                            | `--thinking`                                        |

The kit does not check the model, nor whether it supports the effort. When Pi Roam refuses a model, or a harness ends
because of it, as Pi does, `session start` reports the harness's message. Claude and Codex accept any name and show the
error in the session at its first turn.

- **Claude's effort.** Each launch passes that of `session start --effort` when the session has one, until `/clear`. A level that you pick in the session holds until the next launch, also one that you saved as your
  default. A live session with another effort is no problem to `status`. A level that the model does not support runs as
  the highest supported one below it. `CLAUDE_CODE_EFFORT_LEVEL` in Claude's environment
  [overrides the setting](https://code.claude.com/docs/en/model-config#adjust-effort-level).
- **Grok Build.** `GROK_CONFIG` is Grok's variable for settings that go before `~/.grok/config.toml`. The kit adds both
  keys to the one in your environment. A key that is not set keeps the value of your `GROK_CONFIG`, else that of
  `config.toml`. Grok's options `--model` and `--effort` would change `config.toml`. When you set `GROK_CONFIG_PATH`
  and no `GROK_CONFIG`, the kit adds nothing, and your file decides.
- **Pi Roam.** `PROVIDER` is the provider's name on the server's page. `effort` without `model` applies to the server's
  default model. Without `effort` the model runs at the thinking level of the Session defaults, else `medium`.
- **Session defaults of the Pi Roam project.** Each `session start`, `session restart` and `session join` of
  a Pi Roam session also sets `model`, with its provider, and `effort` in the Session defaults of the workspace's own
  Pi Roam project, so that sessions made on the page there start with them. They replace what was chosen on the page. A
  key that is not set changes nothing, and removing one keeps the last value. The other Session defaults, those of the
  server and existing sessions stay as they are. When it fails, as with a renamed project or one moved
  out of the workspace, the command still succeeds and gives a warning: `pi-roam-defaults-not-set` in the report of a
  start or restart.

Pi Roam saves the model at once, and the other harnesses with the first turn. A session that stops before that can
resume with the defaults of the harness. So does a Pi session whose first start failed, as after a refused model.
Claude also chooses the model again at a resume in the cases that
[its documentation](https://code.claude.com/docs/en/model-config) lists, such as a retired model or a provider with
its own model IDs.

### Settings of a live session

`mode` and `remoteControl` apply when a session launches. A live session that runs without one of them, as
its command line shows, is kept and never restarted by itself: `status` and `session instruct` report
`settings-not-applied` with the file that sets it and the `session restart` that applies it, and `session start` reports the
session as blocked and keeps a wake pause.

## User configuration

`$XDG_CONFIG_HOME/coordination-kit/config.json`, by default `~/.config/coordination-kit/config.json`, holds what you
decide for every workspace on this machine. The file and each key in it are optional. No command writes it, and no
workspace or project can supply it.

```json
{
  "schema": 1,
  "autoUpdate": true,
  "searchPath": ["/opt/agents/bin"],
  "trustedParents": ["/srv/projects"],
  "launch": { "mode": "bypass", "harnesses": { "claude": { "remoteControl": true } } }
}
```

`launch` holds defaults for the `mode` and `harnesses` of [`launch`](#launch), with the same keys and values. Each value
that a workspace's `coordination-kit.json` sets wins over the default here, so a workspace with
`"remoteControl": false` runs without Remote Control, and one that sets only a model keeps the other defaults.
`delivery` describes one workspace and is refused here. These defaults do not reach other
machines or people that use the same workspace.

`review` holds defaults for the [review](#review) of every project, without `required`.

`autoUpdate`, by default `true`, updates a harness before `session start` and `session restart` launch its sessions:

| Harness   | Command                        | Not updated                                                            |
| --------- | ------------------------------ | ---------------------------------------------------------------------- |
| `claude`  | `claude update`                |                                                                        |
| `codex`   | `codex update`                 | While a conversation runs a turn, because its app server can restart   |
| `grok`    | `grok update`                  | While a Grok that the kit started runs, because its leader can restart |
| `pi`      | `pi update --self`             |                                                                        |
| `vibe`    | `uv tool upgrade mistral-vibe` |                                                                        |
| `pi-roam` | None                           | Always: a restart of its server interrupts every session               |

A failed update, as without a network, is the warning `harness-not-updated`, and the installed version starts. So is one
that takes more than 5 minutes, which is ended with every process that it started. A command that launches nothing or is refused updates nothing.

Ctrl-C, SIGTERM or the end of the terminal ends the running updates and then the command. An update that does not end
by itself is killed after 10 seconds, or at a second signal.

Only one update of a harness runs at a time for the user, in any workspace. Another command says that it waits,
and after 5 minutes gives the same warning.

Codex's own question about an update is always off in the kit's sessions, because it would block them.

`searchPath` lists absolute folders, without a colon in their paths, in which the kit looks for the harnesses and its other commands, such as `tmux` and
`gh`. It looks there first, then on `PATH`, then in `~/.local/bin`, the folder of the running Node, on macOS
`/opt/homebrew/bin`, and `/usr/local/bin`. Set it only for a harness that is in none of these. The programs that the kit starts
inherit the same `PATH`. A launcher script in place of a harness must end with `exec`, because the kit sends keys only to
a pane whose foreground program is the harness.

`trustedParents` lists absolute folders. A directory strictly below one of them, by real path, counts as named with
[`--trust`](commands.md#session-start) for every harness, in each `session start` and `session restart`. The folder
itself does not count, nor does a link below it that leads elsewhere. A folder that does not exist is ignored.

This covers everything that you clone below the folder later, so list only folders whose contents you control. For Codex
and Pi there is no exception for a project whose settings run commands, while Claude's dialog that lists them
[stays for you](../design/architecture.md#directory-trust).

The commands that use these settings, such as `session start`, `status` and `check`, refuse with
`user-config-invalid`, naming the file and the cause, and change nothing, when:

- the file is not valid JSON, or has an unknown key or an invalid value;
- a trusted parent is relative, or is the home folder or one that holds it, such as `/`;
- the file is a link, is not yours, or is writable by its group or others.

Messages, wakes and work commands do not refuse because of the file, other than `work review`, and `work new` for an item that needs a
review.

## Wake failure reports

[Wake failure reports](store.md#wake-failure-reports) from `coordination-kit/watchdog` go to the
default role of the [coordinator](#coordinator): its only role, or its `defaultRole`. Without a coordinator, or when that
role has no session, no report is sent.

## CI

For a GitHub remote (`github.com/OWNER/REPO`), sign in to `gh` as the operator.
[work close](commands.md#work-close) checks CI on the released commit and can use a later commit's
results if the release has no runs or its runs failed or were cancelled. There's no list of checks
to configure. With no remote or a non-GitHub remote, the command skips CI.

## State

The state directory is `.coordination-kit/` at the root, ignored by Git. One root has one journal.

Besides tracked files, Coordination Kit leaves these in a checkout:

- `.coordination-kit/` at the root, beside any other kit's `.<kit>/` folder. Git must ignore it:
  the store refuses an unignored state directory with `state-not-ignored`. The `/.*-kit/` pattern
  in `.gitignore` ignores every kit's folder. The kit never writes `.gitignore`; add the pattern yourself.
- `.worktrees/<work-id>/` at each project's checkout root, an item's worker worktree. [init](commands.md#init)
  adds `/.worktrees/` to the `.git/info/exclude` of each checkout.

| Location                                                     | Git     | Content                                                                                   |
| ------------------------------------------------------------ | ------- | ----------------------------------------------------------------------------------------- |
| `coordination-kit.json`, `package.json`, `package-lock.json` | Tracked | The configuration, and the kit pin unless `kit` is `"path"`.                              |
| `<project path>/docs/work/`                                  | Tracked | Work files and decision lines.                                                            |
| `registry.json`, `registry.lock`                             | Ignored | Sessions.                                                                                 |
| `coordination/`                                              | Ignored | The [journal](store.md) and its writer lock.                                              |
| `wake/`                                                      | Ignored | [Wake files](messages.md#wake-files) and [connection files](messages.md#connection-file). |
| `workspace-wakes-paused.json`, `work-sync-*.json`            | Ignored | The [wake pause](commands.md#wake-pause) marker and work sync cursors.                    |
| `init.lock`, `workspace-wakes.lock`, `work-sync.lock`        | Ignored | Locks of `init`, the wake pause and `work sync`.                                          |
| `launch/`                                                    | Ignored | Startup instructions, launch files and the output of detached commands.                   |
| `project-move.json`                                          | Ignored | The plan of a [project move](commands.md#projects-of-another-workspace) in progress.      |
| `moved/`                                                     | Ignored | The configuration of a workspace whose projects all moved, to read its history.           |
| `workspace-move.json`                                        | Ignored | The plan of a [workspace move](commands.md#workspace-move), in the old root.              |
| `workspace-arriving.json`, `arriving/`                       | Ignored | In the new root, the old one and the copy of its state, until that move ends.             |
| `retired-*/`                                                 | Ignored | The state and configuration of a workspace that moved to another folder.                  |
| `artifacts/`                                                 | Ignored | Evidence files work may cite; Coordination Kit neither writes nor reads them.             |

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

Registry files use durable file replacement, and locks are those of `flock(2)`.

### Kit state

Coordination Kit keeps its configuration in `<root>/coordination-kit.json` and its state in
`<root>/.coordination-kit/`. Another tool that shares the root keeps its own in the sibling
`<root>/<tool>.json` and `<root>/.<tool>/`, finds the root through the `root` that
[session list](commands.md#session-list) reports, and keeps any per-project state inside its folder.
Coordination Kit reports no other tool's folder and creates, reads or moves nothing in it.

See the [project configuration example](https://github.com/andornaut/coordination-kit/blob/main/examples/project-config.json)
and the [workspace example](https://github.com/andornaut/coordination-kit/blob/main/examples/config.json).
