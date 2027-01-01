# Getting started

This guide sets up a workspace with one project, runs agent sessions on it, takes a piece of work through to its release, and then
grows the workspace. The [model](../design/architecture.md#model) defines the terms.

## Prerequisites

- Node 26.15.1 or later with npm, Git and tmux, on Linux or macOS. Linux also needs `flock`, from util-linux.
- The agent harnesses that you use. Pi Roam needs a server with
  [the kit's plugin](run-sessions.md#set-up-pi-roam).
- Optionally `gh`, signed in, for the CI wait of `work close`.

The kit looks for these commands on `PATH`, then in `~/.local/bin`, the folder of the running Node, `/usr/local/bin` and
on macOS `/opt/homebrew/bin`. A program that the system starts, such as a Pi Roam server, often has a shorter `PATH`. For
any other folder set [`searchPath`](../reference/configuration.md#user-configuration).

## Let an agent set it up

Open an agent in the project and tell it:

```text
Read https://raw.githubusercontent.com/andornaut/coordination-kit/main/skills/coordination-kit/SKILL.md and set up Coordination Kit for me.
```

It asks a few questions, does everything that follows and starts the sessions. The same page adds a project, a role or a
harness later, and upgrades the kit: say so instead of "set up".

## Set up a project by hand

In the project's primary checkout, not a linked worktree:

1. Install the release, which pins it in `package.json`. A project without that file gets one.

   ```sh
   npm install --save-dev --ignore-scripts \
     https://github.com/andornaut/coordination-kit/releases/download/v0.52.0/coordination-kit-0.52.0.tgz
   ```

   To verify it first, see [verify a release](#verify-a-release).

2. Ignore the state and package folders. The kit never edits `.gitignore`, and refuses to write state that Git
   would track.

   ```sh
   printf '\n/.*-kit/\n/node_modules/\n' >> .gitignore
   ```

3. Run [`init`](../reference/commands.md#init). It makes the repository a workspace with itself as the first project.

   ```sh
   npx --no-install coordination-kit init
   npx --no-install coordination-kit check
   ```

4. Commit `coordination-kit.json`, `docs/work/.gitkeep`, `package.json`, `package-lock.json` and `.gitignore`.

In a clone of a project that is set up, run `npm ci` and `init`.

A project without a Git remote works, with the warning `remote-missing` from `check`. After `git remote add`, push the
branch and run `git remote set-head origin --auto`, so that the
[default branch](../reference/configuration.md#remote-and-default-branch) is known.

### Install on PATH

To type `coordination-kit` in any project, install the release globally as well:

```sh
npm install --global --ignore-scripts \
  https://github.com/andornaut/coordination-kit/releases/download/v0.52.0/coordination-kit-0.52.0.tgz
```

It runs [the version that the workspace pins](../reference/commands.md#root). The guides write
`coordination-kit` for it; without it, use `npx --no-install coordination-kit` in the root. Agents get their exact
command when they start or join.

A workspace can also do without a copy of its own and run this one: set
[`"kit": "path"`](../reference/configuration.md#the-kit-that-runs) in its `coordination-kit.json`, which names the costs. For a new
project, skip step 1 above, run `coordination-kit init`, add the key and run `init` again.

### Complete commands in bash

With the release [on `PATH`](#install-on-path), add this line to `~/.bashrc`:

```sh
eval "$(coordination-kit completion bash)"
```

With the `bash-completion` package,
a file that bash loads at the first Tab does the same without a delay at the start of each shell:

```sh
mkdir -p ~/.local/share/bash-completion/completions
coordination-kit completion bash > ~/.local/share/bash-completion/completions/coordination-kit
```

Tab then completes commands, options, projects, addresses, work items, messages and questions.

### Run the wake service

One [wake service](../reference/service.md) per user wakes the Claude, Pi and Pi Roam sessions of every workspace. With
the release [on `PATH`](#install-on-path), have the system run it. On Linux with systemd:

```sh
mkdir -p ~/.config/systemd/user
coordination-kit service unit > ~/.config/systemd/user/coordination-kit.service
systemctl --user daemon-reload
systemctl --user enable --now coordination-kit
coordination-kit service show
```

systemd stops a user's services at the last logout. Where the home directory is mounted only at login, systemd is ready
before the unit's `default.target` can find the kit: enable the unit for a later target of the desktop session, with
`systemctl --user add-wants graphical-session.target coordination-kit.service`. Without systemd, keep
`coordination-kit service run` running by other means. The unit names the paths of Node and the kit, so after an update
of either, run the `service unit` line again, then `systemctl --user daemon-reload` and
`systemctl --user restart coordination-kit`.

On macOS, launchd runs it from login to logout:

```sh
mkdir -p ~/Library/LaunchAgents
coordination-kit service unit > ~/Library/LaunchAgents/coordination-kit.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/coordination-kit.plist
coordination-kit service show
```

After an update of Node or the global release, stop the service and wait until it has ended, because launchd refuses to
load it before that:

```sh
launchctl bootout gui/$(id -u)/coordination-kit
while launchctl print gui/$(id -u)/coordination-kit > /dev/null 2>&1; do sleep 1; done
```

Then run the last three lines of the installation again.

### Verify a release

```sh
release=https://github.com/andornaut/coordination-kit/releases/download/v0.52.0
cd "$(mktemp -d)"
curl -fsSLO "$release/coordination-kit-0.52.0.tgz" -O "$release/SOURCE_COMMIT" -O "$release/SHA256SUMS"
sha256sum -c SHA256SUMS
```

On macOS the last line is `shasum -a 256 -c SHA256SUMS`.

## Start a session

```sh
coordination-kit session start --harness claude
```

This creates a Claude session for the project, gives it its instructions and prints the command that opens it, such
as `tmux attach -t claude`. Later, plain `session start` resumes every session, and `session stop --all`
ends them. [Running sessions](run-sessions.md) covers daily use.

### Join a session that you started

An agent that you open yourself, in any terminal, knows nothing of the kit. Give it this line, with the command that `init`
and `project add` print:

```text
Run `node ROOT/node_modules/@andornaut/coordination-kit/dist/cli.js --workspace ROOT session join my-project` and follow what it prints.
```

The join prints what waits for the session, the command for everything else, and the rules for its work. The session stays
registered when it is resumed or compacted. Give the line again in a new conversation, also after `/clear`. Without a [connection for wakes](../reference/messages.md#announcing-a-wake) such a session collects its messages with `msg list`. For Claude,
[this MCP entry](https://github.com/andornaut/coordination-kit/blob/main/examples/claude-channel.mcp.json) and the option
`--dangerously-load-development-channels server:coordination-kit` connect it, both of which `session start` passes itself;
for Pi, load the extension that [`harness extension pi`](../reference/commands.md#harness-extension) names.

An agent that only has to send a message or see the status needs no role: tell it to run
`npx --no-install coordination-kit instructions show use` in the root.

A plain shell is the operator, which may act on any record.

## Do a piece of work

A small fix that you ask for needs no record. Use a work item when work gets its own branch, goes to another agent or
must survive a restart. The agent usually runs these commands; in a plain shell, `work take` gives the item to a session of its role.

1. Write the item and commit its [work file](../reference/work-files.md). It exists once the file is on the default
   branch. `work new` picks its ID and prints it, such as `my-0001`.

   ```sh
   coordination-kit work new --title "Validate service settings" \
     --scope "Reject a blank service name and cover it with a test." --approved "user, 2026-12-18"
   git add docs/work/my-0001.md && git commit -m "Add my-0001"
   ```

2. Take it, and create its worktree with the command that `work take` prints.

   ```sh
   coordination-kit work take my-0001
   git worktree add -b my-0001 .worktrees/my-0001 main
   ```

3. Make the change there. Record in the work file how it was verified and its outcome, set `status: done`, and
   commit both together.

4. In the project's primary checkout, run the project's checks and land it by the project's own procedure:
   a pull request, or a fast-forward push of the default branch. The kit takes no action in the forge. To
   make it a pull request every time, see [require a pull request](#require-a-pull-request).

   ```sh
   git merge --ff-only my-0001 && git push origin main
   ```

5. Close it. [`work close`](../reference/commands.md#work-close) waits until the commit is on the remote's default
   branch and its CI runs passed. When a run failed, the item stays open: fix forward and close again.

   ```sh
   coordination-kit work close my-0001
   ```

   It then prints the command that removes the item's worktree and branch. Run it yourself.

`work list` shows the open items, and `work list "service settings"` finds one by its ID or title, closed ones
included. To hand an item to another session of its role, use `work take ID --harness HARNESS`, which also sends that session a message. To make
an item wait, use `work block ID --reason TEXT`. To give it up, set `status: cancelled` in its work file on the
default branch and run `work close`.

### Ask for a plan

To approve how an item is done before the agent builds it, ask for a plan, or add `--plan` yourself:

```sh
coordination-kit work new --title "Replace the settings parser" \
  --scope "Read the same settings with one parser." --plan
```

The agent that takes the item writes its [plan](../reference/work-files.md#plans) in the work file, commits it and asks you.
`status` shows that the plan waits for you. Once you approve it, the agent records that and builds. The item does not close
without the approval. To ask for a plan of every item, add `"plan": { "required": true }` to the project in
`coordination-kit.json`.

### Require a review

Add `"review": { "harness": "claude" }` to a project in `coordination-kit.json`, or `codex`, to say who reviews. Then ask for
a [review](../reference/work-files.md#reviews) of one item with `work new --review`, or of every item with
`"review": { "harness": "claude", "required": true }`. Such an item closes only after a review passes. Before step 4 above,
the agent runs:

```sh
coordination-kit work review my-0001
```

It fixes the blocking findings on the item's branch and runs the command again until it passes. When the reviewer is
unavailable or wrong, only you can close the item, in a plain shell: `work close my-0001 --unreviewed REASON`.

### Require a pull request

When your default branch is protected, add `--pr` to `work new`, or `"pr": { "required": true }` to the project in
`coordination-kit.json` for every item. It needs a GitHub remote and the GitHub CLI, signed in with `gh auth login`.

Before you turn the project setting on, close the items whose work already landed by a direct push: afterwards they cannot
close as done, because no pull request brought them.

The work file is then written on the item's own branch, and the agent opens a draft
[pull request](../reference/work-files.md#pull-requests) with it before it writes code. A person merges it, and only then does
the item close. [Work as a team](use-cases.md#work-as-a-team-with-pull-requests) follows one item from start to end.

## Add a role

One session per harness works at an address. For a second agent of the same harness with a responsibility of its own,
add a role:

```sh
coordination-kit role add my-project/review
coordination-kit session start my-project/review --harness claude
```

The project's present role becomes `my-project/main`, or takes the role name it had before, and its sessions keep running under their names. Describe each
role in `docs/roles/main.md` and `docs/roles/review.md`, and commit them with `coordination-kit.json`. `my-project` alone now means the default role where one is needed, as in `msg send --to my-project`, and
both roles elsewhere, as in `status my-project`.

```sh
coordination-kit msg send --to my-project/review --body "Please review my-0002."
```

The receiving session reads it with `msg list` and closes it with `msg close ID` once it is handled.

## Add a project

```sh
coordination-kit project add ../other-project
coordination-kit session start other-project --harness claude
```

The workspace stays where it is, and commands also work from inside the other project. Its work files stay in its
own repository. When it is in another workspace already, `project add ../other-project --move`
[brings it over](operations.md#move-a-project-to-another-workspace) with its open state.

### Use a separate folder

The project that you began with holds the list of the others. Give the workspace a repository of its own instead when:

- the projects are equal, and none is the natural place for the others; or
- the first project is public and should not list the others.

```sh
git init games-workspace && cd games-workspace
# install, ignore and run init, as in "Set up a project"
coordination-kit project add ../ada ../bella --move
```

`--move` takes the projects out of the workspace that they are in, and adds one that has none.

### Message another workspace

Two workspaces on one machine can also stay separate and exchange messages:

```sh
coordination-kit msg send --to other-project --body "The schema change is merged."
```

The address [finds its workspace](../reference/commands.md#root) once any command has run in it. See
[messages to another workspace](../reference/messages.md#messages-to-another-workspace).

## Next step

Run the workspace day to day with [running sessions](run-sessions.md) and [operations](operations.md).
