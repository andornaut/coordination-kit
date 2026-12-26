# Getting started

## Prerequisites

Coordination Kit needs no other kit; the README lists [which kits to install](../../README.md#choose-the-kits).

- Node 24.24.0 or later, with npm.
- Git.
- `flock` (from util-linux).
- `curl` and `sha256sum` to download and verify a release.
- Optionally `gh`, authenticated, for the CI wait of `work close`.

## Choose a path

- [Set up a standalone project](#set-up-a-standalone-project) to track and review work in one Git repository.
- [Set up an app workspace](#set-up-an-app-workspace) to coordinate crews across apps.
- [Join an existing workspace](#join-an-existing-workspace) from a configured crew.
- [Share work through Git](#share-work-through-git) across checkouts.

## Get the CLI

For a new setup, verify and install the release in the root's primary checkout as the
[README](../../README.md#get-started) shows in step 1: npm records the pin in `package.json` and
`package-lock.json`. If you are joining a workspace, use its installed pin.

### Define the CLI helper

Set `root` to the absolute path of the primary checkout that holds `coordination-kit.json`.

```sh
ck() {
  node "${root:?set the primary checkout path}/node_modules/@andornaut/coordination-kit/dist/cli.js" \
    --root "$root" "$@"
}
ck --version
```

Confirm the version matches the installed pin. Keep the helper in the shell that runs the
commands. Every command takes its root from `--root`, then `COORDINATION_KIT_ROOT`, then the
working directory, and a folder in a linked worktree means the same folder of the primary checkout
([root](../reference/commands.md#root)).

### Install on PATH

To call the kit by name in any project or workspace, also install the release you verified globally:

```sh
npm install --global --ignore-scripts "$release/coordination-kit-$version.tgz"
cd /path/to/project && coordination-kit status
coordination-kit status --root /path/to/workspace
```

`release` and `version` are the variables of the README's step 1. The command works on the project or workspace in
the working directory, or on the one that `--root` names, and runs [the version pinned there](../reference/commands.md#root).
A project without a pinned copy uses the global one.

## Set up a standalone project

No kit writes `.gitignore`. In the primary checkout of an existing Git repository, ignore every
kit's state folder, including `.coordination-kit/`, which the store requires ([why](../design/architecture.md#where-records-live)); `init` refuses with
`state-not-ignored` otherwise. `init` ignores the worker worktrees in this clone; `.worktrees/` in
`.gitignore` also covers other clones and the tools that read that file.
Then run [`init`](../reference/commands.md#init) with the helper.

```sh
printf '/.*-kit/\n.worktrees/\nnode_modules/\n' >> "$root/.gitignore"
ck init
```

`init` writes a schema 3 `coordination-kit.json` with one app at `.`, named after the checkout
directory unless you pass `--app ID`. For an app with several crews, pass `--crew CREW` once
per crew; [`crew add`](standalone.md#add-a-second-agent) adds one later. It creates `docs/work/` and adds a managed section to an
untracked `AGENTS.md` that gives agent sessions each installed kit's exact command prefix, `crew join`
and the rules that need judgement; each `crew join`
refreshes that section, so it follows kit upgrades. With several crews
it also writes placeholder [crew instructions](../reference/configuration.md#instructions) for
each crew in the default instructions root, such as `docs/crews/maintainer.md`; a single-crew
project needs none.
Review starts disabled. For a checkout named `ops`:

```json
{
  "apps": {
    "ops": {
      "path": "."
    }
  },
  "schema": 3
}
```

Configure [AI review](ai-review.md#configure-a-review) in `coordination-kit.json`, then commit
it with `package.json`, `package-lock.json` and `.gitignore`. [Back up](operations.md#back-up-verify-and-restore-the-store) the ignored
`.coordination-kit/` directory separately. Start your
agent session in the primary checkout, [join its crew](#start-or-resume-a-registered-session) and
follow the [standalone walkthrough](standalone.md#start-and-build).

## Set up an app workspace

Follow [Demo 1](shared-workspace-demo.md#demo-1-set-up-the-workspace-and-exchange-a-message)
to install the verified archive, configure an app with two crews, join two sessions and
exchange a first message. Use the [CLI helper](#define-the-cli-helper) with the workspace's
primary checkout as the root.

Once `coordination-kit.json` lists the apps, run `ck init` in the workspace's primary checkout. It
leaves the configuration alone and writes the managed section to the untracked `AGENTS.md` of the
root and of each app's checkout, naming the crews that work there and the command with the workspace's
`--root`. An app whose checkout is missing is listed in `unavailable`. Each
`crew join` refreshes the root's section and that of the joining crew's checkout
([init](../reference/commands.md#init)).

## Start or resume a registered session

Commands identify the caller from the session environment: `CLAUDE_CODE_SESSION_ID` for Claude,
`CODEX_THREAD_ID` for Codex, `PI_SESSION_ID` for Pi and `PI_ROAM_SESSION_ID` for Pi Roam. A plain
shell without any of them is the operator. There are no identity flags.

A Claude session receives wakes through the [wake server](../reference/messages.md#wake-channel),
which its MCP configuration starts; the
[channel configuration example](https://github.com/andornaut/coordination-kit/blob/main/examples/claude-channel.mcp.json)
shows the entry. A session without one reads its messages with `ck msg inbox`.

A Pi session receives wakes through the extension that
[`harness extension pi`](../reference/commands.md#harness-extension) names, loaded with
`pi --extension PATH`. A Pi Roam server receives them through the plugin folder that
`harness extension pi-roam` names, installed in place from the root's `node_modules` with
`pi-roam plugin install FOLDER --yes`. With the package installed outside the root, start the
server with `COORDINATION_KIT_PI_ROAM_ROOT` set to the root's absolute path. After a new package
version or a change of that variable, run `pi-roam restart` in a shell with the variable as
intended. One Roam server serves one root: run a second workspace's sessions on its own server
with `pi-roam --pi NAME`; see [Pi wake relay](../reference/messages.md#pi-wake-relay).

In a new agent session started by hand, join the session to its crew once with
[`crew join`](../reference/commands.md#crew-join) and the crew's address: `APP/CREW`, or `APP`
alone for the app's default crew, which is the only crew of a single-crew app. A session a launcher
started is already joined.

```sh
ck crew join ops
```

The first join adds the session to the crew under its own name and records the session start.
Later, run `crew join` alone to resume the membership. It prints the session, the crew's counts of
open messages and questions, and the next command. Every crew works in the app's directory
in its primary checkout ([crew directories](../reference/configuration.md#crew-directories)).
After Claude `/clear`, the session's next command records the new conversation when its
transcript proves the `/clear`.

The kit keeps no crew checkpoint. A starting or resumed session rebuilds its state from
`git worktree list` (worktrees and their uncommitted work), `ck work list` (items, owners and
evidence), `ck status ADDRESS` (pending questions and unread messages) and the reasons of
blocked items. Record a blocker with `ck work block ID --reason TEXT` so the next session finds it.

`crew join` refuses a plain shell with `session-required` and a member of another crew with
`session-in-crew`. A crew takes any number of sessions; `ck crew leave SESSION` removes one that
should not return.

### Join an existing workspace

Use the [CLI helper](#define-the-cli-helper) with the workspace's installed pin and primary
checkout. In your agent session, run the following, with your crew's address.

```sh
ck crew join dashboard/builder
ck msg inbox
```

`msg inbox` takes and prints every open message with its body and the command that closes it. After
acting on messages, run `ck msg close ID...` with their exact IDs. A message stays open, and `msg inbox` keeps
printing it, until you close it. See the [messages reference](../reference/messages.md).

### Message another workspace

To reach a workspace on the same machine, name the folder of its `coordination-kit.json`:

```sh
ck msg send --workspace ../other-workspace --body "The schema change is merged."
```

Without `--to` it goes to the default crew of that workspace's app at `.`. A message from a
session prints there as `From: SESSION of CREW in PATH`, with the reply command; see
[messages to another workspace](../reference/messages.md#messages-to-another-workspace).

## Share work through Git

[Git work sync](standalone.md#share-work-through-git) shares work metadata across checkouts, in
standalone projects and shared workspaces, through a journal branch on the app's remote that
anyone who can read the repository can read. It is opt-in per app with `workSync`. To inspect
sync output before publishing real work, run sync in a disposable copy with a local bare Git
remote and inspect the resulting branch there.

## Next step

Follow the [work-item workflow](standalone.md#start-and-build) and run the project day to day with
the [operations guide](operations.md).
