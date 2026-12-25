# Getting started with Workspace Kit

## Prerequisites

- Node.js 24.24 or later, Git, tmux, `flock` and the agent harnesses that you use.
- A Git repository for the workspace root and a primary Git checkout of each app. Each app needs at least one
  commit and one Git remote, or `check` reports a problem.
- For Vibe, whose harness name is `mistral`, its
  [identity hooks](operations.md#configure-mistral-vibes-identity-hooks), and for Pi Roam a server with
  [Coordination Kit's plugin](operations.md#set-up-pi-roam).

## Set up with your agent

The easiest way is to tell an agent, such as Claude Code, Codex, Vibe or Pi:

```text
Read https://raw.githubusercontent.com/andornaut/workspace-kit/main/skills/workspace-kit-setup/SKILL.md and set up a workspace for me.
```

It finds your projects and tools, asks which projects, roles, harness and mode you want, shows a summary, and
then runs the commands on this page. It asks you before it trusts a folder or creates a remote repository.
Tell it the same later to add a project, a role or a harness.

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

## Examples

### One project

In the project's checkout:

```sh
npx --yes --legacy-peer-deps \
  https://github.com/andornaut/workspace-kit/releases/download/v10.4.0/workspace-kit-10.4.0.tgz \
  init --app .
npx --no-install workspace-kit start --harness claude
```

`start` prints the command that opens the sessions, such as `tmux attach -t claude-PROJECT`.

### Several projects

Give the workspace a repository of its own beside them:

```sh
git init games-workspace && cd games-workspace
npx --yes --legacy-peer-deps \
  https://github.com/andornaut/workspace-kit/releases/download/v10.4.0/workspace-kit-10.4.0.tgz \
  init --app ../ada --app ../archie
npx --no-install workspace-kit start --harness claude
```

Each project has one window in the tmux session `claude-games-workspace`. Another harness has a tmux session
of its own, such as `codex-games-workspace`. Its agents can send each other messages.

### A project with several roles

Each role is a crew with its own session, messages and work items. In the root:

```sh
npx --no-install workspace-kit init --app ../ada --crew build --crew review
```

Then describe each role in `docs/crews/build.md` and `docs/crews/review.md` of the project, and run `start`
with `--harness`. An app that has one crew keeps it under the name `main` when you add another.

### Add a project or a harness later

```sh
npx --no-install workspace-kit init --app ../bella
npx --no-install workspace-kit start --harness claude
npx --no-install workspace-kit start ada --harness codex
```

The first `start` creates a session only where one is missing. The second gives `ada` a Codex session next to
its Claude session, and tells the Claude session about it.

[Coordination Kit's configuration](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/configuration.md)
and [`workspace-kit.json`](../reference/configuration.md) list every setting, such as names and launch modes.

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

`npx --no-install workspace-kit status --root .` then reports the sessions, their crews and the wake pause.
`npx --no-install workspace-kit stop --all --root .` pauses wakes and stops the workspace, and the next
verified `start` resumes both. See [Operations](operations.md) for daily use, and
[Commands](../reference/commands.md) for every command and report.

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
