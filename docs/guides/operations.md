# Operations

Run these procedures from the workspace root. [Commands](../reference/commands.md)
defines each command's options, report and exit status.

## Inspect the workspace

| Question                                                                                    | Run                                 |
| ------------------------------------------------------------------------------------------- | ----------------------------------- |
| Are the configuration and kit installs valid?                                               | `workspace-kit check --root .`      |
| Which sessions are live, and what do their role checks, wakes and runner show?              | `workspace-kit status --root .`     |
| How would a handoff's target sessions launch?                                               | `workspace-kit status --handoff ID` |
| Runner locks, idle state, package provenance and the last push's CI and deployment outcomes | Delivery Kit's `status --root ROOT` |

`status` changes nothing. Pending questions, quota, HOLD and Remote Control
connection need your own native verification. See
[Verify native project membership](#verify-native-project-membership) for the project check.

## Start and recover sessions

`workspace-kit start --all --root .` keeps live sessions, launches missing or exited
ones, starts the runner when the workspace manages it and it is missing, and
resumes wakes after a verified `start --all`. `workspace-kit start ADDRESS`
recovers only the selected sessions and leaves wakes and the runner alone.

`start` reports a role as blocked when its role check fails or its working
directory is missing (it is not launched), when its live frontend lacks its
[remote configuration](../reference/configuration.md#remote-configuration) or
[launch mode](../reference/configuration.md#launch-mode-match), or when its
launched Claude pane shows a prompt that Workspace Kit does not answer. Fix the reported reason and run `start` again; see
[start](../reference/commands.md#start).

If a launched frontend becomes visible after the startup check, verify the
exact live binding before sending its startup instructions:

```sh
npx --no-install workspace-kit instructions --send ADDRESS --root .
```

The Coordination Kit send receipt supplies `senderVerification`, message
state and wake outcome.

### Recover a session that did not reach its checkout

A Claude session that launches in the workspace root moves to its checkout; see
[Claude launch directory](../design/architecture.md#claude-launch-directory).
When it stays in the root, `start`, `status`, `stop` and `instructions` report
`checkout-not-reached` and leave it running. Answer any prompt in its tmux pane
and submit or clear your own draft, then run:

```sh
npx --no-install workspace-kit regroup ADDRESS --root .
```

It moves the session to its checkout, corrects its group and sends its startup
instructions. If it reports `instructions-not-sent`, run
`workspace-kit instructions --send ADDRESS`.

A session in the root that has run a turn there has already loaded the root's
instruction files, and `regroup` cannot remove them. To drop them, start a new
conversation.

If `regroup` fails, exit the session and run `workspace-kit start ADDRESS`.

A held handoff target is not its role's session yet, so `regroup` does not reach
it. Run `workspace-kit start --handoff ID` again, without `--new`. It finds the
target that it launched, moves it in the same way and reports whether the target
collected its handoff prompt, which waits 600 seconds from the launch. After that
it reports `handoff-prompt-not-delivered`: exit the session and run the command
that the message names.

### Regroup a session in its native app

When a session is under the wrong heading in the Claude or Codex app, or
`start` or `status` reports `group-unverified`, run:

```sh
npx --no-install workspace-kit regroup ADDRESS --root .
```

It corrects live sessions without a restart; `--all` selects every role. It
skips a session that is busy, holds a draft, shows a dialog or has a pending
question, and reports it. A session can regroup itself: the work runs once its
turn ends, and `status` shows the outcome as `regroup`. See
[regroup](../reference/commands.md#regroup).

Only as a fallback, when the command itself cannot run, regroup by hand in an
idle Claude session: run `/remote-control` and choose
"Disconnect this session". If `status` gives the session a `launchCwd`, run
`/cd ROOT/.workspace-kit/group`, after checking that its `.claude/settings.json`
has the [content that `regroup` writes](../design/architecture.md#session-groups).
Run `/remote-control` again, then run `/cd` with the session's `cwd`. The app then
shows the right group, but `status` keeps reporting it as unverified,
because Workspace Kit did not see the registration.

Claude Remote Control refuses a root whose `origin` URL has a path segment
named `.git`, which `check` and `status` report as
`remote-control-origin-rejected`. Set an `origin` URL without that segment.

### Rename a session in the Claude app

A registered session keeps its name in the Claude app when it restarts with
another [title](../design/architecture.md#session-names). Run `/rename TITLE` in
the session with the `title` that `status` reports. The app shows the new name
without a restart. A session that registers Remote Control again takes the new
title itself.

### Verify native project membership

After startup, recovery or handoff, check the exact conversation in its native
client. For Codex 0.179.0, use the existing native project UUID and the selected
effective Codex role addresses to check membership:

```sh
workspace-kit project-check --project ID ADDRESS...
```

When the operator requests a project assignment, run the assignment, then
check it again:

```sh
workspace-kit project-assign --project ID ADDRESS...
workspace-kit project-check --project ID ADDRESS...
```

Verify `ok`, the project ID, each exact registered conversation ID and working
directory in the report. After a handoff to Codex, run these commands once the
handoff is complete and the target is effective. Use the native client to
inspect held targets or other harnesses when supported. If membership or
assignment is unavailable, report that limitation. Codex may reject assignment
for an empty conversation created by `/clear` or `/new`. Retry assignment after
its first durable turn.

Project assignment uses the native metadata API and preserves the registered
checkout, existing conversations and unrelated project groups. Startup and
recovery preserve current membership. Report membership that needs explicit
reconciliation. See
[project-check and project-assign](../reference/commands.md#project-check-and-project-assign).

### Codex mobile grouping

With a Coordination Kit that reports native Codex working directories, Workspace
Kit uses the workspace directory for single-role apps and their own checkout for
multi-role apps. Codex mobile uses this directory when presenting conversations.
Each tmux frontend still launches in its registered checkout. Set that checkout
explicitly for repository commands because the saved Codex working directory can
be the workspace.

Run `workspace-kit regroup ADDRESS` for an idle managed conversation to restore its
grouping without restarting its frontend. `start` does the same, and schedules a
`regroup --when-idle` for a conversation that is not idle at its launch.
After `/clear` or `/new`, the managed pane hook reapplies grouping after verifying
the new binding. Fresh manual Codex launches join first, then use the same
`start` command once Workspace Kit can verify the managed frontend.

### Recover a role

Coordination Kit's `coordination-session` skill owns the identity steps:
which conversation is bound, and replacing one that is gone with
`role join --replace`. Launch and verify the session with these commands:

1. `workspace-kit status ADDRESS` reports the session's `state`, tmux pane,
   frontend, conversation and role check. A `live` session needs nothing.
2. `workspace-kit start ADDRESS` launches a `missing` or `exited` session
   with its registered conversation, on its registered harness, in its tmux
   window, and sends its startup instructions in its working directory.
3. `workspace-kit status ADDRESS` again: the session is `live` with the
   registered conversation, and the report adds no
   `remote-configuration-mismatch`, `mode-mismatch` or `wake-channel-stale`
   problem.
4. [Verify native project membership](#verify-native-project-membership).
   The session rebuilds its state from `git worktree list`, `work list` and
   `status ADDRESS`, as its startup instructions say.

### After `/clear`

`/clear` gives a Claude session a new conversation. Run
`coordination-kit role join` in the session to bind the role to it. Workspace
Kit then keeps the running session as the role's session, rewrites its pane
markers to the new ID, and resumes the new ID on the next launch.

### Configure Mistral Vibe's identity hooks

Install [Mistral Vibe](https://docs.mistral.ai/vibe/code/cli/work-with-cli)
(qualified with version 3.2.7) and configure its model in Vibe's own
configuration. Workspace Kit runs Vibe on the `mistral` harness in the
role's registered checkout. It passes `COORDINATION_KIT_ROOT` and
`WORKSPACE_KIT_MISTRAL_ROLE` to the session and leaves the user's model
and tool settings to Vibe.

Add the following entries to Vibe's existing user `hooks.toml` (normally
`~/.vibe/hooks.toml`, or under `VIBE_HOME` if set). Keep existing entries.
A trusted project's hook with the same name takes precedence, so keep
this name unique. See [Vibe hooks](https://docs.mistral.ai/vibe/code/cli/hooks).

```toml
[[hooks]]
name = "coordination-kit-mistral-start"
type = "session_start"
command = '''
if [ -n "${COORDINATION_KIT_ROOT:-}" ] && \
   [ -n "${WORKSPACE_KIT_MISTRAL_ROLE:-}" ] && \
   [ -n "${TMUX_PANE:-}" ]; then
  exec node "$COORDINATION_KIT_ROOT/node_modules/@andornaut/coordination-kit/dist/cli.js" \
    --root "$COORDINATION_KIT_ROOT" role join "$WORKSPACE_KIT_MISTRAL_ROLE" --mistral-hook >/dev/null
fi
'''

[[hooks]]
name = "coordination-kit-mistral-end"
type = "session_end"
command = '''
if [ -n "${COORDINATION_KIT_ROOT:-}" ] && \
   [ -n "${WORKSPACE_KIT_MISTRAL_ROLE:-}" ] && \
   [ -n "${TMUX_PANE:-}" ]; then
  exec node "$COORDINATION_KIT_ROOT/node_modules/@andornaut/coordination-kit/dist/cli.js" \
    --root "$COORDINATION_KIT_ROOT" role mistral-session-end "$WORKSPACE_KIT_MISTRAL_ROLE" >/dev/null
fi
'''
```

Vibe may ask for directory trust or initial setup in the client. Resolve
those prompts there. The startup hook checks the native session and its
working directory against the role's managed frontend. The end hook
invalidates the ended session's live identity. A resumed Vibe
session can retain its previously saved working directory even when the
launcher selects a different directory.

The hook's working directory is the last observed native directory. Vibe
can change it with `/cd` without a session lifecycle event. Coordination
Kit checks the invoking shell's directory when it verifies a caller; `/cd`
within the registered checkout remains supported.

Vibe `/clear` starts a new conversation. The hooks record the end and the
new binding; resolve a reported identity failure before resuming the role. Durable
inbox collection is available from the verified bound Vibe session.
Automatic wake delivery has no supported Vibe transport in the qualified
release.

## Prepare a handoff target

A user request such as "hand off to Codex" authorizes the transfer through
completion. The [workspace-handoff skill](../design/architecture.md#managed-skills),
which `start` installs, coordinates the internal phases with Coordination Kit's
[target-driven handoff](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/commands.md#target-driven-handoff).
Only the target needs quota to act. A source note is optional context for facts
that the target cannot reconstruct from the work, Git and coordination records.

The request can be made to the source (push) or the target (pull). For a push,
the source opens the requested handoff and starts the target. For a pull, the
target joins the existing open handoff or opens the requested transfer with
`workspace-kit handoff-open --harness HARNESS ADDRESS...`, which takes exact
explicit role addresses and uses the authorized launcher context. From Vibe,
use the sanctioned operator-side launcher outside that process ancestry, such
as the workspace coordinator. Both paths use the same target-led completion.
A bare request to the workspace coordinator selects the roles still on another
harness. A bare individual-role request selects that role. Explicit addresses
override those defaults.

1. Inspect `coordination-kit handoff show` for an interrupted transfer and reuse
   it if the exact scope and harness match. Otherwise, open with
   `coordination-kit handoff open --harness HARNESS ADDRESS...` from the bound
   source, or `workspace-kit handoff-open --harness HARNESS ADDRESS...` for the
   target. Use `mistral` for Vibe.
2. Inspect the targets with `workspace-kit status --handoff ID`, then resume
   existing registered targets with `workspace-kit start --handoff ID`.
   `workspace-kit start --handoff ID --new` creates fresh Claude or Vibe
   targets with `--session-id`. The start report names the new conversation.
   For Codex, follow the steps below.
3. The launcher passes held startup instructions as an initial prompt to
   newly started Claude, Vibe and registered Codex targets. A Claude target
   that launches in the workspace root receives them once it reaches its
   checkout. If it is live there without the prompt, managed Claude settings
   may restrict hooks: ask it in its pane to prepare the handoff with the
   workspace-handoff skill. A Claude or Codex
   target runs `coordination-kit role join ADDRESS` in its native session; a
   managed Vibe target joins through its configured native session-start hook.
   An already-running exact target follows the handoff skill when it receives
   the request. If the current Vibe session lacks a target binding, use the
   managed launcher to prepare or resume a target. Preserve an unverified
   live frontend and report any unmet native step. Verify the recorded target,
   checkout, launch mode and configured remote connection. Follow
   [native project verification](#verify-native-project-membership).
4. The targets request any non-reconstructable context once, when the source
   can act, and wait up to two minutes. A parked or ended source can be
   recovered from the durable records without a reply. Verify a safe
   boundary for outstanding source work before marking that source ready.
   Once every role is ready, the target coordinating the handoff handles
   the delivery step in the skill, then runs `handoff send ID` and
   `handoff complete ID`. Each target collects its inbox, rebuilds its state
   and presents any pending questions. Vibe collects its durable inbox
   manually.

To roll back before completion, the coordinator or authorized operator runs
`coordination-kit handoff cancel ID` and exits each started target frontend
normally at an idle boundary. Workspace Kit selects sessions on each role's
registered harness, so `stop` still selects the sources.

Workspace Kit can resume a registered Codex target with
`workspace-kit start --handoff ID`. It reports the unmet native launch step
when a fresh Codex target is required because there is no saved conversation
before the first turn. As part of the same handoff request, prepare the target
in its named tmux window with its
registered checkout and configured launch mode. Start the native client with
an initial prompt that gives the exact role, workspace root and handoff ID and
instructs the target to follow the handoff skill:

```sh
codex -c 'tui.terminal_title=["thread-title","thread-id"]' \
  --remote "unix://$SOCKET" -C "$CWD" "$MODE_FLAG" "$PROMPT"
```

Resolve `SOCKET` from `coordination-kit role list`, `CWD` from the role, and
`MODE_FLAG` from the configured Codex launch mode (`--approve-for-me` or
`--dangerously-bypass-approvals-and-sandbox`). The target runs `role join ADDRESS` in that native conversation. Verify its exact
thread, pane, launch mode and remote connection. Preserve an existing target
whose identity is uncertain.

After a completed Codex handoff, run `workspace-kit start --handoff ID` from
outside the selected target panes (another session or a plain shell) when the
frontends are idle. To select
particular roles, add their addresses. The command requires each target
conversation recorded during the handoff to match the current registry. It
keeps correctly configured frontends and relaunches missing, exited or
verified incompatible frontends with their exact registered conversations,
working directories and launch settings. A live frontend with a pending
prompt or ambiguous identity is preserved. If a hand-started target cannot be
verified, exit it normally when idle and clear the now-idle unmarked pane
before retrying. A frontend in an unexpected tmux window is also preserved.
Use `workspace-kit status ADDRESS` to verify the completed target. Follow
[Verify native project membership](#verify-native-project-membership) for any
requested project. Preserve existing project membership and report any needed
explicit reconciliation.

## Stop and restart a workspace

Run `workspace-kit stop --all --root .` before a reboot or to stop coordinated
activity. It pauses wakes, stops a runner that the workspace manages once every
app is idle, and exits each verified frontend. Frontends with a pending
question or a pane prompt stay open. If an exit fails, check the reported pane
and conversation in its client, then retry. `workspace-kit stop ADDRESS` exits
only the selected sessions; see [stop](../reference/commands.md#stop).

Restart with `workspace-kit start --all --root .`. Only a verified `start --all`
resumes wakes.

## Rename the workspace root

Run every command from a plain shell outside the workspace's sessions.

1. In the root's own Claude session, while it is idle, run `/cd` with an app's
   checkout. It is the only session whose conversation depends on the root's path.
2. Run `workspace-kit stop --all --root OLD_ROOT`, which also pauses wakes and
   stops the runner. It reports the root's session as blocked and leaves it open.
   Exit any other session that it reports.
3. Rename the directory.
4. In the root's session, run `/cd NEW_ROOT` and answer the trust prompt. Then
   exit it, because its wake channel still names the old path.
5. If the root's remote repository was renamed too, run
   `git -C NEW_ROOT remote set-url origin URL`.
6. Update absolute paths to the old root in configuration, instructions and shell
   files.
7. Run `git worktree repair` in the root, and in each app inside it, with the paths
   of its linked worktrees.
8. Run `workspace-kit start --all --root NEW_ROOT`. It registers Claude sessions
   again and moves Codex conversations from the old path. Then run
   `workspace-kit status --root NEW_ROOT`.

## Change the package set

Install a new Coordination Kit, Delivery Kit or Workspace Kit release, or
change the kit configuration, during planned downtime. Each release's notes
list its required changes.

1. Record pins, bindings, pending decisions, holds, delivery controls,
   schedules and cursors. For an app-only change, drain that app's delivery.
2. Park affected workspace writers. `workspace-kit stop --all --root .` pauses wakes
   and stops a runner that the workspace manages; stop an external runner with
   the installed Delivery Kit's `runner stop --root ROOT`. Verify that the resident
   exited, both locks are free, and admitted gates, CI watches and reporting
   have drained. See Delivery Kit's
   [supervision reference](https://github.com/andornaut/delivery-kit/blob/main/docs/reference/runner.md#supervision).
3. For selected state, use the matching offline reader and preserve
   verification and export access.
4. Install the exact qualified package set at the workspace root, as in
   [Install and register the workspace](getting-started.md#install-and-register-the-workspace),
   and apply its configuration. Run `workspace-kit check` and verify the
   versions and recorded state before restarting.
5. Resume the recorded bindings. Use `workspace-kit start --all --root .` for
   managed runners and the existing supervisor for external ones. Verify runner
   identities, singleton locks, controls and cursors, and the next scheduled
   receipt.
6. A Claude frontend that kept running needs no restart after a Coordination Kit
   change, because its wake channel server replaces itself. Only a server that
   Coordination Kit 24.6.0 or earlier started needs one last reconnect: use `/mcp`
   for its `coordination-kit` server, or `workspace-kit stop ADDRESS` and
   `workspace-kit start ADDRESS`, then read its inbox. `status` reports a
   [stale wake channel](../design/architecture.md#stale-wake-channels).
