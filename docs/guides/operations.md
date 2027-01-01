# Operations

`coordination-kit` stands for the command [on `PATH`](getting-started.md#install-on-path), run in the root or in the
checkout of a project. [Commands](../reference/commands.md) gives each command's syntax and output.

## Check what needs attention

| Question                                   | Command                         | Reports                                                                            |
| ------------------------------------------ | ------------------------------- | ---------------------------------------------------------------------------------- |
| What needs my attention now?               | `coordination-kit status`       | Questions, unread messages, sessions, work, the runner and the next step           |
| Is the setup sound?                        | `coordination-kit check`        | Configuration errors, invalid work files and missing prerequisites                 |
| Which work items are open?                 | `coordination-kit work list`    | The open items of every project with their milestones; `work list PROJECT` for one |
| What is the state of one item?             | `coordination-kit work show ID` | Owner, state, store record, assignee, branch and worktree                          |
| What happened to one message and its wake? | `coordination-kit msg show ID`  | The message, who has it, and the outcome and reason of its latest wake             |

A starting session rebuilds its state from `git worktree list`, `work list`, `status ADDRESS` and the reasons of blocked
items, so record a wait with `work block ID --reason TEXT`.

## Recover a wake

A wake is a notice that a message is waiting. If the notice fails, the message stays open.
The recipient can still read it with `coordination-kit msg list`. To check the latest delivery attempt,
run `coordination-kit msg show ID` and look up the reason below.

| Reason                       | Action                                                                                     |
| ---------------------------- | ------------------------------------------------------------------------------------------ |
| `recipient-question-pending` | The wake follows once the question is answered or cancelled.                               |
| `session-not-running`        | Start a session at the address or wait for one to start.                                   |
| `manual-list-required`       | Have the recipient run `coordination-kit msg list`.                                        |
| `workspace-wake-paused`      | Run `coordination-kit wake resume` when wakes should start again.                          |
| `wake-service-unreachable`   | Check `service show` and the [log](../reference/service.md#log). Restart it if it stopped. |
| `wake-service-incompatible`  | [Update the service](../reference/service.md#compatibility) and restart it.                |

An `accepted` wake means the notice went through. Until the recipient reads its messages, the kit groups
new messages from the same senders under that notice for 10 minutes. A different sender or a message
after 10 minutes triggers a new notice for all waiting messages.

After three failures since the last read, the watchdog sends one
[wake failure report](../reference/store.md#wake-failure-reports) to the
[coordinator's](../reference/configuration.md#coordinator) default role. A pending question, a stopped session, paused wakes and manual retrieval don't count. See [Wakes](../reference/store.md#wakes) for all outcomes.

## Pause wakes

`coordination-kit wake pause` waits for wakes in progress, then withholds new ones across the workspace.
Messages are still stored and stay readable. `coordination-kit wake resume` restarts wakes and
`coordination-kit status` reports the pause as `wakes.paused`; see [workspace wake pause](../reference/store.md#workspace-wake-pause).

## Allow Claude Code's own session messages

Claude Code sessions can also message each other directly, without Coordination Kit. By default, a
session that bypasses permission prompts, such as one started with `--dangerously-skip-permissions`,
holds a message from a session that does not, auto mode included, until you approve it. An
interactive session drops the message when the dialog stays unanswered, after five minutes by
default. `coordination-kit msg send` is unaffected: its message stays open.

To deliver these messages without a prompt, set this in `~/.claude/settings.json`, or change
**Messages from your other sessions** in `/config`:

```json
{ "crossSessionInbound": "accept" }
```

Any local session can then instruct a session that runs without permission checks. A project's
settings can only make the value stricter (`hold` or `refuse`). See Claude Code's
[cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging).

## Rename a project or a role

[`project rename OLD NEW` and `role rename PROJECT/OLD PROJECT/NEW`](../reference/commands.md#project-rename-and-role-rename) rename it in
the configuration, the registry, the history and the name of the instructions file in `docs/roles`. A role
rename also updates the work files whose `role` names the former role.

1. Stop its sessions, since their names can change.
2. Run the rename from a plain shell or a session of the project.
3. Commit the files that the command names.
4. Update scripts, instructions and other configuration that name the former address: it no longer addresses anything.
5. Run `session start`.

### A rename that another clone made

Pulling a rename updates the configuration but leaves the local registry and history under the old name.
Commands can then fail with `registry-role-unconfigured`. The messages and questions are still there.

1. Stop the affected sessions before pulling. If you already pulled, temporarily restore the old configuration
   with `git restore --source ORIG_HEAD coordination-kit.json`, stop the sessions, then run
   `git restore coordination-kit.json` to reapply the new configuration.
2. When the pull has one rename, run the same command. It finishes the rename here and reports it as `Finished`.
3. When it has several, list the commits with
   `git log --reverse --oneline ORIG_HEAD..HEAD -- coordination-kit.json`. For each one with a rename, in this order, run
   `git restore --source COMMIT coordination-kit.json` and then its rename.
4. Run `git restore coordination-kit.json`. There is nothing to commit.
5. Run `session start`.

`ORIG_HEAD` is the commit from before the pull until the next merge, rebase or reset; later, give that commit instead.

## Move a project to another workspace

A project belongs to [one workspace](../reference/configuration.md#one-workspace-per-project). In the workspace that it goes to:

1. Stop its sessions: `coordination-kit session stop PROJECT --workspace OLD_ROOT`.
2. Run `coordination-kit project add PATH --move`. `project add --from OLD_ROOT` brings every project of that workspace instead.
   Use a plain shell or a session of this workspace's [coordinator](../reference/configuration.md#coordinator).
3. Commit the configuration of both workspaces.
4. Run `coordination-kit session start PROJECT`.

Sessions, open messages, pending questions and started, blocked or reviewed work come along. The older history stays readable in the old
workspace; see [projects of another workspace](../reference/commands.md#projects-of-another-workspace).

## Move the workspace to another folder

[`workspace move`](../reference/commands.md#workspace-move) moves the workspace, with its store, into a project, or into a folder
of its own. The old folder stays and becomes an ordinary project when it was one.

1. From a plain shell, run `coordination-kit session stop --all`. Exit any session that it reports as running.
   A session with a pending question counts as busy: answer it first, or add `--now`, which keeps the question.
   Stop a delivery runner that is not `managed` with `delivery-kit runner stop`.
2. To move into the checkout of Coordination Kit, follow [its own guide](kit-checkout.md).
3. Run `coordination-kit workspace move PATH`. When it stops part way, run it again.
4. Commit what it prints, in the repositories of both folders, and add the lines that it names to `.gitignore`.
5. Delivery Kit takes its own state along. Do what its warnings say: a runner that systemd or launchd runs needs its
   service set up for the new path. A runner that you start yourself needs its `--notify` addresses again.

   When the result says that the state stayed, no Delivery Kit was installed in the old one. Before its runner starts in the new
   folder, install both kits there and run `delivery-kit workspace move NEW --workspace OLD`. Or run
   `delivery-kit delivery pause PROJECT --reason TEXT` there for each project that was paused, which otherwise delivers as
   its `delivery-kit.json` says. Pending deployments, CI watches and unsent notices are then not taken up again.

6. In the new folder, run `check` and `session start`. With several projects the tmux sessions follow
   [the name of the workspace](../reference/configuration.md#the-name-of-the-workspace), such as `claude-NEW`, and a window
   that is still open under an old name moves there. With one project they stay `claude`, `codex`, `grok`, `vibe` and `pi`.

The Pi Roam project of the workspace moves along when the server runs with a plugin that fits the kit. Otherwise a warning
says what to change on the server's page.

To remove the old folder from the workspace, set `coordinator` to another project and run `project remove`.

## Rename the workspace root

Use this procedure if the workspace root is also a project. Otherwise,
[move the workspace](#move-the-workspace-to-another-folder). Run shell commands outside the workspace's sessions.

1. When a project is at the root, run `/cd` with another trusted directory in its idle Claude session. It is the only
   session that you have to move before the rename.
2. Run `coordination-kit session stop --all --workspace OLD_ROOT`. It reports the root's session as blocked and leaves it
   open. Exit any other session that it reports.
3. Rename the directory.
4. In the root's session, run `/cd NEW_ROOT` and answer the trust prompt. Then exit it, because its connector still
   names the old path.
5. If the remote repository was renamed too, run `git -C NEW_ROOT remote set-url origin URL`.
6. Update absolute paths to the old root in configuration, instructions and shell files.
7. Run `git worktree repair` in the root, and in each project inside it, with the paths of its linked worktrees.
8. In the new root, run `session start` and `status`. Then commands in its projects
   find the new folder. On the page of the Pi Roam server, give the project of the workspace the
   new folder in its Session defaults. A Pi session goes on in a copy of its conversation, and Pi keeps the old file.
9. A Vibe session whose folder was renamed is reported as blocked, because Vibe still works in the old one. In its
   pane, run `/cd ..` and then `/cd` with its new folder. Then run `session restart` with its address.

Pi and Vibe need the same `session start` and `/cd` when only the checkout of a project was renamed. `session start`
also moves a Pi Roam session whose folder is gone.

## Upgrade

1. With a [managed runner](delivery.md), run `coordination-kit session stop --all`: it has to stop.
   When a session stays busy, all keep running and the busy one is reported.
2. Run the `init` of the new release in the root. It replaces the pinned one and refreshes what the kit manages. Read
   [Upgrade](../reference/commands.md#upgrade) for its refusals.

   ```sh
   npx --yes --ignore-scripts @andornaut/coordination-kit@latest init
   ```

   npm offers a release once it is approved there, which can be later than on GitHub.

   With a newer release [on `PATH`](getting-started.md#install-on-path), `coordination-kit init` does the same.
   When Delivery Kit has to change with it, `init` refuses with `kit-unsupported` before it changes anything: install
   both together, then run `init`:

   ```sh
   npm install --save-dev --save-exact --ignore-scripts @andornaut/coordination-kit@latest @andornaut/delivery-kit@latest
   ```

   If `init` reports `config-invalid`, check the reported field against the new release's
   `docs/reference/configuration.md`. Correct the configuration, commit it and run `init` again.

   A workspace with [`"kit": "path"`](../reference/configuration.md#the-kit-that-runs) is upgraded, with all others like it, by
   `npm install --global --ignore-scripts @andornaut/coordination-kit@latest`. Do step 1 for each of them first, and the other steps in each,
   with `coordination-kit init`.

3. Run `check`.
4. Run `session restart --all`, or `session start` after a stop. Wakes use the new release
   at once, but a session keeps the rules it was told, and Pi the extension that it loaded. For Pi Roam, [move the plugin to the new release tag](run-sessions.md#set-up-pi-roam) before
   the restart when `check` says that it is older. Leave a newer one, which other workspaces need.
5. Commit `package.json`, `package-lock.json` and `coordination-kit.json`.

The [wake service](../reference/service.md#division-of-work) runs the copy of the kit that printed its unit. Upgrading a
workspace's pinned copy doesn't require a service restart. After upgrading the copy that the service runs,
[update and restart the service](getting-started.md#run-the-wake-service).

## Back up, verify and restore the store

The state directory `.coordination-kit/` is ignored by Git, so back it up separately from the
repository. `coordination-kit store verify` verifies the event hash chain and writes nothing.

A journal that cannot be read refuses with `journal-corrupt`, `journal-chain-broken` or `chain-broken`, and
`coordination-kit status` reports the store as unavailable with that code. To restore:

1. Stop every kit session and all Delivery Kit writers, and confirm they have stopped.
2. Identify the known-good backup outside the checkout; do not overwrite it.
3. If the current state must be preserved, move `.coordination-kit/` to a separate recovery directory
   outside the checkout.
4. Restore the known-good backup as `.coordination-kit/` with its original ownership and modes.
5. Run `coordination-kit store verify` and check that ownership and modes match the known-good backup
   before restarting any kit session or Delivery Kit writer.

## Remove a project

Its conversations stay in their harnesses, and its work files and instructions in its checkout.

1. Run `coordination-kit session stop PROJECT`.
2. When Delivery Kit delivers the project, follow the removal steps in its
   [operations guide](https://github.com/andornaut/delivery-kit/blob/main/docs/guides/operations.md).
3. From a plain shell, run [`coordination-kit project remove PROJECT`](../reference/commands.md#project-remove). It refuses while the
   project has started work and says how to clear each item. Settle the open questions and messages that it lists.
4. Commit `coordination-kit.json`.

The [coordinator](../reference/configuration.md#coordinator), by default the project at the root, cannot be removed: set
`coordinator` to another project first.

## Remove the kit

Run `coordination-kit session stop --all`, and with Delivery Kit follow its
[Remove Delivery Kit](https://github.com/andornaut/delivery-kit/blob/main/docs/guides/operations.md#remove-delivery-kit).
Work files and role instructions are the project's own and stay.

| Remove                                                                           | With                                                                                                                                                                              |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The package and its pin                                                          | `npm uninstall @andornaut/coordination-kit`, then commit                                                                                                                          |
| `coordination-kit.json`                                                          | `git rm`, then commit                                                                                                                                                             |
| `.coordination-kit/` of the root, which holds every message, question and record | Delete it: Git has no copy                                                                                                                                                        |
| The lines of the kit in each `.git/info/exclude`                                 | Delete `/.worktrees/` and `/.coordination-kit/`                                                                                                                                   |
| A connector entry in your own Claude MCP configuration                           | Delete the `coordination-kit` entry                                                                                                                                               |
| The wake service, when no other workspace uses it                                | `systemctl --user disable --now coordination-kit`, or on macOS `launchctl bootout gui/$(id -u)/coordination-kit`, then delete its [file](getting-started.md#run-the-wake-service) |
| `coordination-kit/` in `~/.config` and `~/.local/state`                          | Delete them when no other workspace uses the kit                                                                                                                                  |
| The Pi Roam plugin                                                               | Delete it when no other workspace uses it                                                                                                                                         |

## Share work through Git

Use [work sync](../reference/work-files.md#journal-branch) to share progress across clones, including your own
on another machine. The remote journal branch records starts, parents, blocks and finishes. Anyone with read
access can see each author's Git name and email. Enable sync only if you trust the repository's writers
with work decisions. Sessions, assignments, messages and block reasons stay local.

Set `"workSync": true` on the project in `coordination-kit.json` and commit it. In each clone, run `init` and then

```sh
coordination-kit work sync
```

Work commands sync changes automatically. A [sync failure](../reference/commands.md#sync-after-a-transition)
leaves the local change intact. The next sync retries transient failures.

`work take` imports published changes first. It warns if someone else started the item or the remote is
unreachable, but still takes the item. Agree on who will continue before you both start work.

Upgrade every clone to a version that records authors before one of them records work: an earlier version leaves an item
with an author out of its sync, and replaces it with its own form when it has the item too.

Pull the default branch before syncing. For a pending [pull request](../reference/work-files.md#pull-requests),
fetch the item's branch too. Sync checks the work file's role and status against the journal.
If it finds conflicts or invalid items, it lists them, syncs unrelated items and exits 1.

- **`work-journal-conflict`**: both sides changed the item. Settle it with
  `work sync --resolve ID=published`, which takes the published entries, or `ID=local`, which publishes this clone's form.
- **`not synced`**: the work file breaks a rule of `check` or differs from the journal. Fix the file, or pull the
  default branch, and sync again.

A clone that refuses with `work-journal-diverged` saw a different tip, or the branch was rewritten: restore the accepted
history, or move that clone's cursor `.coordination-kit/work-sync-<hash>.json` aside. Do not replace journal files or
force push. [`work sync`](../reference/commands.md#work-sync) has the full rules.

## Prune the store

[`store prune`](../reference/commands.md#store-prune) removes the history that no longer
carries live state from the store. Setup and everyday coordination do not need it.
`coordination-kit store prune --before 2026-11-01` keeps everything that ended on or after that date, such as
recent message history.

The prune holds the writer lock while it writes a fresh journal of the events that still carry live
state and swaps it in. Open messages, outstanding wakes, the latest start of each session, open work
records and the finish of each finished item, and every question and rename stay. Closed messages,
settled wakes, earlier session starts and the other events of finished work go, except the task or item of a
[one-off session](../reference/commands.md#one-off-tasks) that still exists. A writer that meets
the lock waits up to five seconds, then refuses with the transient `journal-busy`; retry the command. An
interrupted prune leaves the old or the new journal whole; the next write finishes or discards the swap.

## Summarize old work

Closed work files pile up, and later ones reverse earlier ones. Replace the ones that closed first
with a few [topic summaries](../reference/work-files.md#summaries). Run `summary start` and
`summary close` in the same worktree, since each reads the summaries of the worktree it runs in:

1. Ask an agent to run `coordination-kit summary start --before 2026-11-01`, or `--limit 50` for the 50 files that
   closed first, and to follow what it prints. It writes or updates `docs/summaries/`. When a
   [size limit](../reference/configuration.md#projects-and-roles) is close, the command warns and the
   agent asks you whether to raise it.
   One run takes at most 80 KB of work files, or one larger file. If it leaves some of your selection out,
   it prints the command for the next run, to use after `summary close`. One commit can hold all runs.
2. The agent runs `coordination-kit summary close`, which writes the index of the summaries and checks them, then
   deletes the work files they cover and the links to those files. It refuses while a work file is
   cited by no summary, until the agent confirms that nothing in it was lost. If the agent stops
   halfway, run `coordination-kit summary start` again: it resumes with the same files.
3. Read the summaries, and any reference doc the agent moved a rule to. Git still has the deleted
   files.
4. Commit the summaries and the deletions together, and land the commit on the default branch.

Repeat the steps when closed work has piled up again. The agent then corrects the existing summaries
from the newer work files.

## Clean up temporary artifacts

If everyone can retrieve the same artifact from a commit and path, a published asset and checksum or an
evidence record, put that reference in the work item or message. Verify the contents and access before
deleting a copy.

If someone still needs a temporary copy, record its owner, who needs it, why and when the owner can delete
it. Before removing a worktree, branch or scratch folder, check `coordination-kit session list` and
`coordination-kit work show ID` for active users and jobs. [Handle linked messages](../reference/messages.md#read-and-close-messages).
Once the last user or job finishes, the owner records the result and removes only that copy.

### After release

In the [work record](../reference/work-files.md#verification), note the project, work ID, released Git revision,
outcome and relevant check and delivery IDs. Remove generated proofs, logs, screenshots, input snapshots and
build outputs once they're no longer needed. Keep published assets, required recovery copies and anything an
active user, job or pending decision still needs. Record who owns each copy, why and when it can be removed.
