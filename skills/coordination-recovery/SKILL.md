---
name: coordination-recovery
description: Recover an existing Coordination Kit role on its registered harness and exact native session. Verify session-start proof and preserve WIP, holds, and pending questions.
---

# Coordination recovery

Use the pinned Coordination Kit CLI with the primary checkout as `--root`. Resolve the
authorized role, effective harness, exact bound conversation, worktree, and current phase with
`role list ROLE`.

1. Verify the exact native session and its checkout through the project's existing session
   procedure. Reuse it if already live. If no frontend is live, resume the exact conversation
   after verifying it is resumable. Preserve the recorded worktree, branch, and WIP. A
   conflicting or unverifiable session is a blocker. A new or replacement ID needs separate
   authority; with it, a new session on the same harness runs `join ROLE --replace` once the old
   session has ended. Use the handoff workflow for a harness change.
2. The recovered role runs `join` from the verified session. It resumes the session's existing
   binding and records the session start. Check the role, harness, conversation, registry phase,
   and checkpoint it prints against the requested binding. `role check ROLE` verifies the
   binding and its conversation without a session. A held role or a binding refusal needs
   resolution from the authorized owner. Keep the existing holds in place.
3. Read the checkpoint and reconcile existing work, inbox originals (`msg peek`), and pending
   prompts (`question list --state pending`). Preserve a visible native question. If its
   visibility is unknown, report that separately. If a recorded pending question needs to be
   presented again, its owner presents the exact wording and options and waits for the user's
   explicit answer. Preserve independent holds and continue approved work only when its own
   gates allow it.

Report each exact role recovered, already live, or blocked. Cite the `join` output and name
unverified state. Other services need their own evidence.
