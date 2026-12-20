---
name: workspace-handoff
description: Move workspace roles between Claude, Codex and Vibe through the handoff phases prepare, send, complete and cancel. Use when asked to hand off roles, or to prepare, send, complete or cancel a handoff. Not for recovering a role on its current harness (Coordination Kit's coordination-session skill).
---

# Workspace handoff

`ck`, `dk` and `wk` run each kit installed at the workspace root:
`node ROOT/node_modules/@andornaut/KIT/dist/cli.js --root ROOT`. Coordination Kit's
[coordination-session](https://github.com/andornaut/coordination-kit/blob/main/skills/coordination-session/SKILL.md)
skill defines `role join`, parking and the handoff records; Workspace Kit's
[handoff target steps](https://github.com/andornaut/workspace-kit/blob/main/docs/guides/operations.md#prepare-a-handoff-target)
define launch and verification. Use Coordination Kit 24 or later for target-driven handoffs.
`wk start` installs this skill; edit it only in Workspace Kit.

## Rules

- Move only the roles the user selected; an app's address moves all of its roles.
- Recheck `ck handoff show ID` before each phase. The target sessions drive the handoff.
- Launch targets only with `wk start`, except Codex targets the handoff target steps start by
  hand.
- Never answer or close another owner's pending question. Preserve uncommitted work, holds and
  runner gates. Run no tests, builds or releases only to move ownership.

## Prepare

1. Check quota on the source and target harnesses. If the target has none, report it and start nothing.
2. The coordinator opens the handoff for the target harness and selected addresses with `ck handoff open`.
3. Inspect the targets with `wk status --handoff ID`. `wk start --handoff ID --new` starts one
   fresh conversation per Claude or Vibe target; start Codex targets as the handoff target steps say.
   Start the workspace coordinator's target, the root app's role, last.
4. Each Claude or Codex target runs `ck role join ADDRESS` before the handoff is sent.
   A Vibe target (`mistral`) joins through its configured native `session_start` hook.
   Each target keeps the handoff hold.
   Verify the target conversation recorded for each role and its frontend, pane, launch mode and
   remote configuration. Use native verification for a hand-started Codex target where Workspace
   Kit cannot establish those facts.
5. Each target asks its live source once for a handoff note with `ck msg send --to ADDRESS`,
   before the source is ready. A Vibe source has manual inbox collection; confirm that it reads
   the request from its native session. A missing native wake does not establish source unavailability.
   The source parks as coordination-session says, leaving its note
   open and ending with
   `ck handoff ready`. The target runs `ck handoff wait ID --until ready --timeout 2m`, which
   waits for every source to be ready. On timeout, check each outstanding source. For a source
   confirmed unavailable or ended, use [recovery prepare](#recovery-prepare). Continue waiting
   for an active source. Sources stay idle so the handoff can be cancelled.

### Recovery prepare

The user's handoff request authorizes recovery of a source confirmed crashed, out of quota,
unreachable or ended. Verify the condition through the source's runtime facts before preparing
it from its records. Preserve its frontend and pending questions.

1. Read `git worktree list`, `ck work list`, `ck status ADDRESS` and available pane scrollback.
2. Keep uncommitted tracked changes without touching the tree: `git stash create`, then
   `git branch handoff-wip/ROLE-DATE SHA`. List untracked files by path.
3. Send the role's address one message with key `handoff-note-ID`, its next action, that branch
   and paths, the open message IDs (`ck msg history ADDRESS`, `ck msg show ID`) and each
   unrecorded visible prompt with its exact text and options. Leave it open for the target.
4. When the source is confirmed ended, its target runs `ck handoff ready ADDRESS`. For a
   confirmed unavailable source whose frontend remains, the coordinator records readiness
   from a bound source-side session or plain shell after verifying the source is parked. A timeout or missing visibility alone is insufficient.

Cancel waits until the source can act again.

## Send

1. Once every role has a joined target and is ready, the target coordinating the handoff checks
   scope, bindings and acceptance again.
2. When `workspace-kit.json` sets `delivery.managed`, deliver each delivery app named in the
   handoff's selected addresses whose `main` is ahead of `origin/main` with
   `dk delivery ship APP --key KEY`, repeating the key until the receipt reports the outcome.
   Route a failed check to the app's owner. Stop the runner only if the user asks, with
   `dk runner stop`.
3. The coordinating target runs `ck handoff send ID`.

## Complete

1. Recheck scope, bindings and acceptance, then the coordinating target runs
   `ck handoff complete ID`. Coordination Kit starts each accepted target's session.
2. Each target collects its handoff message (Vibe runs `ck msg inbox` manually), rebuilds the role's state and presents recorded
   pending questions again.
3. Exit each source frontend in its pane at an idle boundary; `wk stop` now selects the
   target. A moving coordinator's source exits last.
4. After a completed Codex handoff, run `wk start --handoff ID` from outside the selected target panes
   at an idle boundary (another session or a plain shell). It preserves a correctly configured
   frontend or relaunches the exact accepted conversation. Add addresses to select particular
   roles. Reconcile any reported blocked target as the handoff target steps describe, then retry.
5. Restart a stopped runner with `wk start --all` and check the next delivery with
   `dk status`.

## Cancel

Before completion, the coordinator runs `ck handoff cancel ID` to keep each role on its source.
Exit each started target in its pane (`wk stop` does not select it) and restart a stopped runner
with `wk start --all`.
