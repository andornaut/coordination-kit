---
name: coordination-session
description: Recover a Coordination Kit role in its exact registered session or carry out a separately authorized cross-harness handoff in a shared workspace.
---

# Coordination session

Use the pinned Coordination Kit CLI with the primary checkout as `--root`. Resolve the
authorized roles, effective harnesses, bound conversations, working directories and phases with
`role list` and `role check`. Follow the project's native session procedures. Preserve WIP,
pending questions and independent holds throughout.

## Bind a new session

A session with no binding runs `role join ROLE` once, naming the role as `APP/ROLE`, `APP` for a
single-role app, or `APP --default-role` for the app's default role. It binds a role that has no
conversation on its effective harness, records the session start and syncs the managed skills. A
role works in its app's primary checkout on the default branch, the `cwd` that `role list`
reports; start the session there. A role bound to
another conversation is refused: recover the bound session, replace it (below) or move it with a
handoff. Claude subagents and Codex child threads act as their parent's role and never run
`role join`.

## Replace an ended session

With separate approval to replace a role's conversation, first verify that the bound session has
ended and cannot be resumed, and read its last checkpoint. Start a new session on the role's
effective harness in the role's `cwd` and run `role join ROLE --replace` there. The output names the
replaced conversation in `replaced`, and the old conversation is refused from then on. A role on
the other harness needs the transfer below. Reconcile the checkpoint, inbox, questions and holds
as in recovery step 3.

## Recover on the current harness

Recovery authorizes reuse of the current binding only. A new or replacement conversation
needs separate approval. Stop if the binding conflicts with the live session or cannot be
verified. A harness change requires the handoff procedure below.

1. Verify the exact native session and its checkout through the project's existing session
   procedure. Reuse it if already live. If no frontend is live, resume the exact conversation
   after verifying it is resumable. Preserve the recorded worktree, branch, and WIP. A
   conflicting or unverifiable session is a blocker. A new or replacement ID needs separate
   authority; with it, a new session on the same harness runs `role join ROLE --replace` once the
   old session has ended. Use the handoff workflow for a harness change.
2. The recovered role runs `role join` from the verified session. It resumes the session's existing
   binding and records the session start. Check the role, harness, conversation, registry phase,
   and checkpoint it prints against the requested binding. `role check ROLE` verifies the
   binding and its conversation without a session. A held role or a binding refusal needs
   resolution from the authorized owner. Keep the existing holds in place.
3. Read the checkpoint and reconcile existing work, inbox originals (`msg inbox --peek`), and
   pending prompts (`question list --state pending`). Preserve a visible native question. If its
   visibility is unknown, report that separately. If a recorded pending question needs to be
   presented again, its owner presents the exact wording and options and waits for the user's
   explicit answer. Preserve independent holds and continue approved work only when its own
   gates allow it.

Report each role as already live, recovered or blocked. Cite the `role join` output and identify
unknowns. Verify other services separately.

## Transfer across harnesses

Use only with explicit transfer authority for the exact scope. Preparation permits no
activation. Link disposable artifacts to the handoff operation and follow the temporary
artifact rules in the pinned package's `docs/guides/operations.md`.

1. Resolve the authorized roles and exact source bindings with `role list` and `role check`.
   Open with `handoff open --harness HARNESS ADDRESS...`, naming the target harness (`claude` or
   `codex`) and each selected role (`APP` for every role of an app). Omit the addresses, which
   selects every role not on the target, only if explicitly authorized. Recheck the exact handoff with
   `handoff show ID` before continuing or retrying.
2. Each source owner records a durable checkpoint with existing worktrees, WIP, pending questions,
   holds, relevant inbox IDs, and the next action, then runs `handoff ready` in its source
   session. Ready sets its handoff hold and the source stays idle. For a source session that has
   ended, verify its last checkpoint, then run `handoff ready ADDRESS` from another session or a
   plain shell. Once every selected role is ready, the operator runs `handoff send ID`.
3. Each exact target session runs `role join ROLE`. It registers the session as the role's target
   conversation and starts nothing: the role stays on its source harness until completion.
   Verify that each target accepted its role and checkpoint and will stay idle. Native presence
   and a delivered notice are separate from acceptance.
4. Recheck scope, bindings, and acceptance, then run `handoff complete ID`. It requires a target
   conversation for every role, makes the target harness effective, releases the handoff holds
   and wakes each role once. Each target then runs `role join` to record its session start and
   verifies its role, harness, and bound conversation. Reconcile the checkpoint, open questions,
   holds, inbox, and outstanding work. Honour independent holds and resume only approved work.
5. Verify the result in `handoff show ID` and `role check`. Report readiness, acceptance,
   completion, and session start separately, including any unavailable scope.

Before completion, `handoff cancel ID` keeps each role on its source harness, releases the
handoff holds and wakes each role. If targets performed work, verify scope, quiesce them through
the project's procedure and reconcile their work first. A completed transfer needs a separately
approved handoff to move ownership again.
