---
name: workspace-handoff
description: Move workspace roles between Claude and Codex through the handoff phases prepare, send, complete and cancel. Use when asked to hand off roles, or to prepare, send, complete or cancel a handoff. Not for recovering a role on its current harness (Coordination Kit's coordination-session skill).
---

# Workspace handoff

`ck`, `dk` and `wk` run each kit installed at the workspace root:
`node ROOT/node_modules/@andornaut/KIT/dist/cli.js --root ROOT`. Coordination Kit's
[coordination-session](https://github.com/andornaut/coordination-kit/blob/main/skills/coordination-session/SKILL.md)
skill defines `role join`, parking and the handoff records; Workspace Kit's
[handoff target steps](https://github.com/andornaut/workspace-kit/blob/main/docs/guides/operations.md#prepare-a-handoff-target)
define launch and verification. `wk start` installs this skill; edit it only in Workspace Kit.

## Rules

- Move only the roles the user selected; an app's address moves all of its roles.
- Recheck `ck handoff show ID` before each phase.
- Launch targets only with `wk start`, except Codex targets the handoff target steps start by
  hand.
- Never answer or close another owner's pending question. Preserve uncommitted work, holds and
  runner gates. Run no tests, builds or releases only to move ownership.

## Prepare

1. Open the handoff for the target harness and selected addresses with `ck handoff open`.
2. Ask each source to park as coordination-session says, ending with `ck handoff ready`, and to
   reply READY. A source that has not replied READY within two minutes cannot act: use the
   [recovery prepare](#recovery-prepare).
3. When `workspace-kit.json` sets `delivery.managed` and every role is ready, deliver each
   delivery app named in the handoff's selected addresses whose `main` is ahead of
   `origin/main` with `dk delivery ship APP --key KEY`,
   repeating the key until the receipt reports the outcome. Route a failed check to the app's
   owner. Stop the runner only if the user asks, with `dk runner stop`.
4. Sources stay idle so the handoff can be cancelled. Sending needs a separate user request.

### Recovery prepare

The user's handoff request authorizes this for a crashed, out-of-quota, unreachable or silent
source. Prepare it from its records, without typing into or exiting its pane.

1. Read `git worktree list`, `ck work list`, `ck status ADDRESS` and the pane's scrollback.
2. Keep uncommitted tracked changes without touching the tree: `git stash create`, then
   `git branch handoff-wip/ROLE-DATE SHA`. List untracked files by path.
3. Send the role's address one message with its next action, that branch and paths, the open
   message IDs (`ck msg history ADDRESS`, `ck msg show ID`) and each unrecorded visible prompt
   with its exact text and options.
4. Run `ck handoff ready ADDRESS` from another bound session or a plain shell.

Cancel waits until the source can act again.

## Send

1. Check quota on both harnesses. If the target has none, report it and start nothing.
2. Inspect the targets with `wk status --handoff ID`. `wk start --handoff ID --new` starts one
   fresh conversation per Claude target; start Codex targets as the handoff target steps say.
   Start the workspace coordinator's target, the root app's role, last.
3. Verify with `wk status --handoff ID`: each target is `live` on the target harness, with no
   `remote-configuration-mismatch` (Remote Control) or `mode-mismatch` (launch mode) problem.
4. Run `ck handoff send ID`. Each target runs `ck role join ADDRESS` and stays held.

## Complete

1. Recheck scope, bindings and acceptance, then run `ck handoff complete ID`.
2. Each target collects its handoff message, rebuilds the role's state and presents recorded
   pending questions again.
3. Exit each source frontend in its pane at an idle boundary; `wk stop` now selects the
   target. A moving coordinator's source exits last.
4. Relaunch each hand-started Codex target with `wk start ADDRESS` when idle.
5. Restart a stopped runner with `wk start --all` and check the next delivery with
   `dk status`.

## Cancel

Before completion, `ck handoff cancel ID` keeps each role on its source. Exit each started
target in its pane (`wk stop` does not select it) and restart a stopped runner with
`wk start --all`.
