# Getting started

Start with one Git repository and one agent. You can [add roles](#add-a-role) and [other projects](#add-a-project)
to the same workspace later. See the [model](../design/architecture.md#model) for definitions.

## Prerequisites

- Node 26.15.1 or later with npm, Git and tmux, on Linux or macOS. Linux also needs `flock`, from util-linux.
- The agent harnesses that you use. Pi Roam needs a server with
  [the kit's plugin](run-sessions.md#set-up-pi-roam).
- For GitHub pull requests and CI checks in `work close`, install `gh` and sign in with `gh auth login`.

The kit looks for these commands on `PATH`, then in `~/.local/bin`, the folder of the running Node, `/usr/local/bin` and
on macOS `/opt/homebrew/bin`. A program that the system starts, such as a Pi Roam server, often has a shorter `PATH`. For
any other folder set [`searchPath`](../reference/configuration.md#user-configuration).

## Let an agent set it up

Open an agent in the project and tell it:

```text
Read https://raw.githubusercontent.com/andornaut/coordination-kit/main/skills/coordination-kit/SKILL.md and set up Coordination Kit for me.
```

The agent asks about your setup, configures the workspace and starts the sessions. You can use the same
instructions later to add a project, role or harness, or to upgrade the kit. For manual setup, follow the steps below.

## Set up a project by hand

Work in the project's primary checkout. If you cloned a project that already pins the kit, run
`npm ci` and `npx --no-install coordination-kit init` and [start a session](#start-a-session).
For a new setup, follow these steps.

1. Install the release, which pins it in `package.json`. A project without that file gets one.

   ```sh
   npm install --save-dev --save-exact --ignore-scripts @andornaut/coordination-kit
   ```

   Keep `--save-exact`: `init` reads the version from `package.json` and does not understand a range. The GitHub release
   has the same archive, which you can [verify](#verify-a-release) and install instead.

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

A project without a Git remote works, with the warning `remote-missing` from `check`. After `git remote add`, push the
branch and run `git remote set-head origin --auto`, so that the
[default branch](../reference/configuration.md#remote-and-default-branch) is known.

### Install on PATH

To type `coordination-kit` in any project, install the release globally as well:

```sh
npm install --global --ignore-scripts @andornaut/coordination-kit
```

The global command runs [the version pinned by the workspace](../reference/commands.md#root).
Without a global install, replace `coordination-kit` in these guides with `npx --no-install coordination-kit`
and run it in the workspace root. Agents get the exact command when they start or join.

To use the global version for a new workspace, skip step 1 above. Run `coordination-kit init`, set
[`"kit": "path"`](../reference/configuration.md#the-kit-that-runs) in `coordination-kit.json` and run `init` again.
Upgrading the global version then affects every workspace with this setting.

### Complete commands in bash

With the release [on `PATH`](#install-on-path), add this line to `~/.bashrc`:

```sh
eval "$(coordination-kit completion bash)"
```

If you have `bash-completion`, you can load completions on the first Tab instead of at shell startup.
Use this file instead of the line above.

```sh
mkdir -p ~/.local/share/bash-completion/completions
coordination-kit completion bash > ~/.local/share/bash-completion/completions/coordination-kit
```

Tab then completes commands, options, projects, addresses, work items, messages and questions.

### Run the wake service

One [wake service](../reference/service.md) per user wakes the Claude, Grok, Pi, Pi Roam and Vibe sessions of every workspace. With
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
release=https://github.com/andornaut/coordination-kit/releases/download/v0.58.0
cd "$(mktemp -d)"
curl -fsSLO "$release/coordination-kit-0.58.0.tgz" -O "$release/SOURCE_COMMIT" -O "$release/SHA256SUMS"
sha256sum -c SHA256SUMS
```

On macOS the last line is `shasum -a 256 -c SHA256SUMS`. To install this release in a project, give `npm install` the
URL of the download in place of the package name. An entry with a local path works only on one machine, so use the path of
the verified file only with `--global`.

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

Replace `ROOT` with the workspace root and `my-project` with the address from the printed command.
The agent stays registered across resumes and context compactions. Repeat the instruction for a new
conversation, including after `/clear`.

Without a [wake connection](../reference/messages.md#announcing-a-wake), the agent checks for messages with
`msg list`. For automatic notices when you start the harness yourself, use the following settings.

- **Claude** needs [this MCP entry](https://github.com/andornaut/coordination-kit/blob/main/examples/claude-channel.mcp.json)
  and `--dangerously-load-development-channels server:coordination-kit`. `session start` supplies both.
- **Pi** needs the [extension](run-sessions.md#pi) that [`harness extension pi`](../reference/commands.md#harness-extension) locates.
- **Grok Build** and **Vibe** get notices only in a session that `session start` opened. A Vibe that you opened yourself
  cannot join either: exit it and run `session start ADDRESS --harness vibe`.

An agent that only has to send a message or see the status needs no role: tell it to run
`npx --no-install coordination-kit instructions show use` in the root.

A plain shell is the operator, which may act on any record.

## Do a piece of work

Use a work item when a change needs its own branch, goes to another agent or must survive a restart.
For a small fix, you can just ask the agent.

The agent usually runs these commands. In a plain shell, `work take` assigns the item to a session of its role.
This example assumes you can push to `main` on `origin`. If your project requires pull requests,
[follow the team example](use-cases.md#work-as-a-team-with-pull-requests) instead.

1. Create the item on the default branch. Replace `my-0001` throughout with the ID that `work new` prints
   before committing the [work file](../reference/work-files.md).

   ```sh
   coordination-kit work new --title "Validate service settings" \
     --scope "Reject a blank service name and cover it with a test." --approved "user, $(date +%F)"
   ```

   `--scope` takes one line. To write paragraphs or a list, put the scope in a file and use `--scope-file FILE` instead.

   ```sh
   git add docs/work/my-0001.md && git commit -m "Add my-0001"
   ```

2. Take the item. From a plain shell, add `--harness claude` if the role has several sessions and you
   want Claude to take it. The agent creates the worktree with the command that `work take` prints.

   ```sh
   coordination-kit work take my-0001
   git worktree add -b my-0001 .worktrees/my-0001 main
   ```

3. Make the change in the worktree and run the project's checks. Record the results in the work file,
   set `status: done` and commit the work file with the code. If the item [requires a review](#require-a-review),
   get a passing review before merging.

4. Merge and push from the primary checkout.

   ```sh
   git merge --ff-only my-0001 && git push origin main
   ```

5. [Close the item](../reference/commands.md#work-close). The kit checks that the remote's default branch
   includes the commit. On GitHub it also checks CI. By default, if no runs appear within two minutes,
   the check passes. If CI fails, fix the problem and try again.

   ```sh
   coordination-kit work close my-0001
   ```

   It then prints the command that removes the item's worktree and branch. Run it yourself.

Use `work list` to see open items or `work list --match "service settings"` to search by ID or title, including closed items.

- To assign the item to a session and notify it, run `work take ID --harness HARNESS`.
- To record a delay, run `work block ID --reason TEXT`.
- To cancel the item, commit `status: cancelled` in its work file on the default branch and run `work close ID`.

### Ask for a plan

To approve the approach before the agent starts coding, ask for a plan or add `--plan` to `work new`.

```sh
coordination-kit work new --title "Replace the settings parser" \
  --scope "Read the same settings with one parser." --plan
```

Commit the work file and take the item as above. The agent commits its [plan](../reference/work-files.md#plans)
and asks for your approval. You can see the pending request in `status`. Once you approve, the agent records
your decision and starts work. Without approval, the item can't close as done.

To require a plan for every item, add `"plan": { "required": true }` to the project in `coordination-kit.json`.

### Require a review

Choose a reviewer by adding `"review": { "harness": "claude" }` to the project in `coordination-kit.json`.
Use `"codex"` for Codex, or `"pi-roam"` for a model of your
[Pi Roam server](run-sessions.md#set-up-pi-roam). Add `--review` to `work new` for one item, or set
`"review": { "harness": "claude", "required": true }` for every item.

After committing the change and before merging, the agent requests a [review](../reference/work-files.md#reviews).

```sh
coordination-kit work review my-0001
```

It fixes the blocking findings on the item's branch and runs the command again until it passes. When the reviewer is
unavailable or wrong, only you can close the item, in a plain shell: `work close my-0001 --unreviewed REASON`.

### Require a pull request

When your default branch is protected, add `--pr` to `work new`, or `"pr": { "required": true }` to the project in
`coordination-kit.json` for every item. It needs a GitHub remote and the GitHub CLI, signed in with `gh auth login`.

**Before enabling this for the project**, close any completed items you already pushed directly. The setting applies
to open items too, and a direct push won't satisfy the merge check.

`work new` creates the item's branch and worktree. Commit the work file there. The agent opens a draft
[pull request](../reference/work-files.md#pull-requests) before writing code. After a person merges it, the agent
pulls the default branch and closes the item. [Work as a team](use-cases.md#work-as-a-team-with-pull-requests)
shows the commands.

## Add a role

An address identifies a project or a role within it. Each role can have one regular session per harness.
To give a second Claude agent a separate responsibility, add a role and start its session.

```sh
coordination-kit role add my-project/review
coordination-kit session start my-project/review --harness claude
```

The original role keeps its name or becomes `my-project/main` if it had none. Its sessions keep running.
Describe each role in its file under `docs/roles/` (here, `main.md` and `review.md`). Commit both files
with `coordination-kit.json`.

`status my-project` shows both roles. A message to `my-project` goes to the default role.
To reach the reviewer, use the full address.

```sh
coordination-kit msg send --to my-project/review --body "Please review my-0002."
```

The receiving session reads it with `msg list` and closes it with `msg close ID` once it is handled.

## Add a project

```sh
coordination-kit project add ../other-project
coordination-kit session start other-project --harness claude
```

An agent in any session of the workspace can also run `project add`. Commit the files that it lists, each in its
own repository.

Once the workspace has a second project, its tmux sessions are named after
[the workspace](../reference/configuration.md#the-name-of-the-workspace), such as `claude-my-project` instead of `claude`.
To move windows that are already open, run `session start` without an address, as `project add` prints.

The workspace stays where it is, and commands also work from inside the other project. Its work files stay in its
own repository. When it is in another workspace already, `project add ../other-project --move`
[brings it over](operations.md#move-a-project-to-another-workspace) with its open state.

### Use a separate folder

By default, the first project's repository lists the other projects. Use a separate workspace repository
if no project is the obvious choice or a public project should keep that list private.

```sh
git init games-workspace && cd games-workspace
# install, ignore and run init, as in "Set up a project"
coordination-kit project add ../ada ../bella --move
```

`--move` transfers projects from their current workspaces and adds any that have no workspace yet.

### Message another workspace

Two workspaces on one machine can also stay separate and exchange messages:

```sh
coordination-kit msg send --to other-project --body "The schema change is merged."
```

The address [finds its workspace](../reference/commands.md#root) once any command has run in it. See
[messages to another workspace](../reference/messages.md#messages-to-another-workspace).

## Next step

Run the workspace day to day with [running sessions](run-sessions.md) and [operations](operations.md).
