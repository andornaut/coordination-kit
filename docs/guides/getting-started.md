# Getting started with Workspace Kit

## Prerequisites

- Node.js 24.24 or later, Git, tmux, `flock` and the agent harnesses that you use.
- A Git repository for the workspace root and a primary Git checkout of each app. Sessions start without a
  Git remote, but `check` then warns with `remote-missing`.
- For Vibe, its
  [identity hooks](operations.md#configure-vibes-identity-hooks), and for Pi Roam a server with
  [Coordination Kit's plugin](operations.md#set-up-pi-roam).

## Set up with your agent

The easiest way is to tell an agent, such as Claude Code, Codex, Vibe or Pi:

```text
Read https://raw.githubusercontent.com/andornaut/workspace-kit/main/skills/workspace-kit-setup/SKILL.md and set up a workspace for me.
```

It finds your projects and tools, asks which projects, roles, harness and permission mode you want, shows a
summary, and then runs the commands on this page. It asks you before it trusts a folder or creates a remote
repository. Tell it the same later to add a project, a role or a harness.

To keep it as the skill `workspace-kit-setup`, save the file as
`~/.agents/skills/workspace-kit-setup/SKILL.md`, and for Claude Code link that folder from
`~/.claude/skills/workspace-kit-setup`.

## Set up yourself

1. Choose the workspace root. For one app, use the app's primary checkout. For a shared workspace, use a
   repository of its own beside the apps.
2. In the root, run [`init`](../reference/commands.md#init) as in the [examples](#examples). It installs
   Coordination Kit and Workspace Kit, writes the configuration and runs `check`. `--legacy-peer-deps`
   keeps `npx` from looking for Coordination Kit in the npm registry.
3. Commit the files that the report lists under "Changed files", each in its own
   repository, and run one of the commands under "Next", for the harness you want.

In a clone of a configured workspace, run `npm ci` instead.

### Install on PATH

To call the kit by name in any workspace, install a release globally as well:

```sh
npm install --global --ignore-scripts --legacy-peer-deps \
  https://github.com/andornaut/workspace-kit/releases/download/v12.1.0/workspace-kit-12.1.0.tgz
workspace-kit status --root /path/to/workspace
```

It works on the workspace at `--root`, else in the working directory, and runs
[the version that is installed there](../reference/commands.md#root). `workspace-kit` then replaces
`npx --no-install workspace-kit` on this page, and in a new root its `init` replaces the `npx` command with the URL.

## Examples

### One project

In the project's checkout:

```sh
npx --yes --legacy-peer-deps \
  https://github.com/andornaut/workspace-kit/releases/download/v12.1.0/workspace-kit-12.1.0.tgz \
  init --app .
npx --no-install workspace-kit start --harness claude
```

`start` prints the command that opens the sessions, such as `tmux attach -t claude-PROJECT`.

### Several projects

Give the workspace a repository of its own beside them:

```sh
git init games-workspace && cd games-workspace
npx --yes --legacy-peer-deps \
  https://github.com/andornaut/workspace-kit/releases/download/v12.1.0/workspace-kit-12.1.0.tgz \
  init --app ../ada --app ../archie
npx --no-install workspace-kit start --harness claude
```

Each project has one window in the tmux session `claude-games-workspace`. Another harness has a tmux session
of its own, such as `codex-games-workspace`. Its agents can send each other messages.

### A project with several roles

Each role is a crew with its own session, messages and work items. In a root that is set up, for a project
that is not registered yet:

```sh
npx --no-install workspace-kit init --app ../ada --crew build --crew review
```

In a new root, use the `npx` command with the URL from the examples above. An app that is already registered
keeps its first crew under the name `main`.

Then describe each role in `docs/crews/build.md` and `docs/crews/review.md` of the project, and run `start`
with `--harness`.

### Add a project or a harness later

```sh
npx --no-install workspace-kit init --app ../bella
npx --no-install workspace-kit start --harness claude
npx --no-install workspace-kit start ada --harness codex
```

The first `start` creates a session only for a crew that has none of that harness. The second gives `ada` a
Codex session next to its Claude session, and tells the Claude session about it.

[Coordination Kit's configuration](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/configuration.md)
and [`workspace-kit.json`](../reference/configuration.md) list every setting, such as names and the
[permission mode](../reference/configuration.md#permission-mode).

## Check, start and stop

Check the configuration and kit installs before starting. The read-only check prints one report and exits 1 if
it finds problems.

```sh
npx --no-install workspace-kit check --root .
```

Start a session of the harness in each crew. Each session runs in its app's
[working directory](../design/architecture.md#working-directories).

```sh
npx --no-install workspace-kit start --harness claude --root .
```

`npx --no-install workspace-kit status --root .` then reports the sessions, their crews and the wake pause. When
a session is stopped, waits for your answer or is blocked in a pane, or the wakes are paused, it ends with the
commands to run next.
`npx --no-install workspace-kit stop --all --root .` pauses wakes and stops the workspace, and the next
verified `start` resumes both. See [Operations](operations.md) for daily use, and
[Commands](../reference/commands.md) for every command and report.

## Upgrade

Read the notes of the new release first: they list the changes that your configuration needs. Then stop the
workspace and run the `init` of the new release in its root. Make those changes after `init`, because the
installed release has to read the configuration until then, and start again:

```sh
npx --no-install workspace-kit stop --all --root .
npx --yes --legacy-peer-deps \
  https://github.com/andornaut/workspace-kit/releases/download/v12.1.0/workspace-kit-12.1.0.tgz \
  init --root .
npx --no-install workspace-kit start --root .
```

The [README](https://github.com/andornaut/workspace-kit#get-started) has the URL of the latest release. `init`
installs the versions of Coordination Kit and Workspace Kit that belong to that release, never an older one,
and refuses while a session or the delivery runner runs. It changes no settings. It also leaves Delivery Kit alone,
and fails when the new release needs a newer one: then
[change the package set](operations.md#change-the-package-set). Commit the files that the report lists
under "Changed files".

## Add delivery

[Delivery Kit](https://github.com/andornaut/delivery-kit) is an optional add-on for scheduled, checked
delivery. Follow
[its guide for a workspace](https://github.com/andornaut/delivery-kit/blob/main/docs/guides/getting-started.md#a-workspace)
to install it and to give an app a `delivery-kit.json`. For a runner that Workspace Kit starts and stops, also
set [`delivery.managed`](../reference/configuration.md#delivery) to `true`.

[Remove Delivery Kit](https://github.com/andornaut/delivery-kit/blob/main/docs/guides/operations.md#remove-delivery-kit)
gives the steps to take it out again.

## Next step

Set up a workspace on top of Workspace Kit:
[Games Workspace getting started](https://github.com/andornaut/games-workspace/blob/main/docs/guides/getting-started.md).
