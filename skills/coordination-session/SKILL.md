---
name: coordination-session
description: Recover a Coordination Kit role in its exact registered session or carry out a separately authorized cross-harness handoff in a shared workspace.
---

# Coordination session

Use the pinned Coordination Kit CLI with the primary standalone checkout or shared coordinator
as `--root`. Resolve the authorized roles, effective harnesses, bound conversations, worktrees
and phases from the registry. Follow the project's native session procedures. Preserve WIP,
pending questions and independent holds throughout.

## Recover on the current harness

Recovery authorizes reuse of the current binding only. A new or replacement conversation
needs separate approval. Stop if the binding conflicts with the live session or cannot be
verified. A harness change requires the handoff procedure below.

1. Verify the exact conversation and checkout. Reuse a live frontend. If none is live,
   verify resumability before resuming the same ID in the recorded worktree and branch.
2. The recovered role runs `session start` in that session. Check the role, harness,
   conversation, registry phase and checkpoint. Refer a fence or held phase refusal to
   its owner. Leave holds in place.
3. Reconcile the checkpoint, work, inbox originals and pending prompts. Preserve visible
   native questions and report unknown visibility. When a prompt needs presenting again,
   its owner repeats the exact wording and options and waits for an explicit user answer.
   Resume only approved work whose gates allow it.

Report each role as already live, recovered or blocked. Cite session-start evidence and
identify unknowns. Verify other services and scheduled coverage separately.

## Transfer across harnesses

Use only in a shared workspace with explicit transfer authority for the exact scope.
Preparation permits no activation. Link disposable artifacts to the handoff operation
and follow the temporary artifact rules in the pinned package's `docs/reference/store.md`.

1. Verify source and target bindings and preserve the original selection for rollback.
   Run `handoff open --scope ROLE --to TARGET`, repeating `--scope` for each role.
   Use `all` only with explicit authority. Check `handoff show ID` before advancing or retrying.
2. Each source owner checkpoints worktrees, WIP, questions, holds, inbox IDs and next action,
   runs `handoff ready ID` and stays idle under its handoff hold. Once every selected source
   is ready, the operator runs `handoff state ID prepared`.
3. Verify each exact target session accepted its role and checkpoint and will remain idle.
   Presence or delivery alone cannot establish acceptance. Record that evidence before
   `handoff state ID sent`.
4. Recheck scope, bindings and acceptance. Run
   `harness select --harness TARGET --expected-revision N --role ROLE`, repeating `--role`
   for the exact scope. On revision conflict, reread and requalify. Selection fences the
   source and admits the target. Activation still needs its own receipt.
5. Each target runs `session start` and verifies its role, harness and bound conversation.
   Stop on a fence or phase refusal. Reconcile the checkpoint, questions, holds, inbox and
   work. Run `handoff active ID` to release only that role's handoff hold. Honour independent
   holds and resume only approved work.
6. Verify each activation in `handoff show ID` before `handoff state ID completed`. Report
   readiness, acceptance, selection, activation and unavailable scope separately.

Before completion, `handoff state ID cancelled` releases remaining handoff holds. If routing
changed, first verify scope and work, quiesce affected targets, reconcile their work and
restore the exact source routing under authorization with a fresh registry revision.
After completion, moving ownership again requires a separately approved handoff.
