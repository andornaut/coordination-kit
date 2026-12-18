---
name: coordination-session
description: Bind, recover or replace a Coordination Kit role's session, or hand roles between Claude and Codex. Use when a role's session starts, resumes, has ended, or must move harness. Not for inbox wakes or work (coordination-lifecycle).
---

# Coordination session

Run the project's pinned Coordination Kit CLI as `ck`
([CLI helper](https://github.com/andornaut/coordination-kit/blob/main/docs/guides/getting-started.md#define-the-cli-helper))
from the primary checkout, or name it with `--root` or `COORDINATION_KIT_ROOT`.
[Commands](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/commands.md)
gives syntax and output. Recovery reuses the current binding only; a replacement conversation or
a harness transfer needs separate approval for its exact scope.

Resolve roles, harnesses, bound conversations, working directories and phases with `ck role list`
and `ck role check`. Preserve WIP, pending questions and independent holds throughout.

**Rebuild a role's state** from `git worktree list` (worker worktrees and uncommitted work),
`ck work list`, `ck status ADDRESS` and the inbox. The kit keeps no checkpoint.

## Bind a new session

Start in the role's `cwd` from `ck role list`, its app's primary checkout, and run
`ck role join ADDRESS` once ([role join](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/commands.md#role-join)).
A role bound to another conversation is refused: recover, replace or hand it off. Claude
subagents and Codex child threads act as their parent's role and never join.

## Recover on the current harness

Stop if the binding conflicts with the live session or cannot be verified.

1. Verify the exact native session and checkout through the project's session procedure. Reuse it
   if live, else resume the exact conversation once verified resumable.
2. Run `ck role join` there and check the role, harness, conversation and phase it prints against
   the requested binding. A held role or a refusal goes to its authorized owner.
3. Rebuild the role's state, reconcile inbox originals (`ck msg inbox --peek`) and pending
   questions, and continue approved work only when its gates allow. To present a recorded question
   again, its owner shows the exact wording and options and waits for the user's answer.

Report each role as live, recovered or blocked, citing the `role join` output and naming unknowns.

## Replace an ended session

With approval, verify that the bound session has ended and cannot be resumed, run
`ck role join ADDRESS --replace` from a new session on the same harness in the role's `cwd`, then
rebuild and reconcile as in recovery step 3.

## Transfer across harnesses

Follow [move roles between harnesses](https://github.com/andornaut/coordination-kit/blob/main/docs/guides/operations.md#move-roles-between-harnesses).
Preparation activates nothing.

1. Open with `ck handoff open --harness HARNESS ADDRESS...`; omit the addresses only when every
   role not on the target is authorized. Recheck `ck handoff show ID` before each step or retry.
2. Each source records each blocker with `ck work block WORK --reason TEXT`, sends one message to
   its own address with its next action and the inbox IDs that matter, leaves it open, then runs
   `ck handoff ready`. For an ended source, run `ck handoff ready ADDRESS` from another session.
3. Once every role is ready, `ck handoff send ID`. Each target session runs `ck role join ADDRESS`
   and stays idle. Native presence or a delivered notice is not acceptance.
4. Recheck scope, bindings and acceptance, then `ck handoff complete ID`. Each target runs
   `ck role join`, collects its handoff message with `ck msg inbox`, rebuilds the role's state and
   resumes only approved work.

`ck handoff cancel ID` keeps each role on its source; quiesce and reconcile any target work first.
Report readiness, acceptance, completion and session start separately.
