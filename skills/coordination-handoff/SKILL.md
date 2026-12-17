---
name: coordination-handoff
description: Transfer authorized roles between harnesses in a shared Coordination Kit workspace. Record source readiness, verify exact target acceptance, and activate under a revision-checked selection.
---

# Coordination handoff

Use the pinned Coordination Kit CLI with the primary checkout as `--root`. Follow the project's
existing procedures for native session operations. For resuming a role on its current harness,
use coordination-recovery.

Link disposable artifacts to the existing handoff operation. When creating or consuming them, follow
[Temporary artifacts](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/store.md#temporary-artifacts)
in the pinned package's `docs/reference/store.md`.

1. Resolve the authorized roles and exact source bindings with `role list` and `role check`.
   Open with `handoff open HARNESS ADDRESS...`, naming the target harness (`claude` or `codex`)
   and each selected role (`APP` for every role of an app). Omit the addresses, which selects
   every role not on the target, only if explicitly authorized. Recheck the exact handoff with
   `handoff show ID` before continuing or retrying.
2. Each source owner records a durable checkpoint with existing worktrees, WIP, pending questions,
   holds, relevant inbox IDs, and the next action, then runs `handoff ready` in its source
   session. Ready sets its handoff hold and the source stays idle. For a source session that has
   ended, verify its last checkpoint, then run `handoff ready ADDRESS` from another session or a
   plain shell. Once every selected role is ready, the operator runs `handoff send ID`.
3. Each exact target session runs `join ROLE`. It registers the session as the role's target
   conversation and starts nothing: the role stays on its source harness until completion.
   Verify that each target accepted its role and checkpoint and will stay idle. Native presence
   and a delivered notice are separate from acceptance.
4. Recheck scope, bindings, and acceptance, then run `handoff complete ID`. It requires a target
   conversation for every role, makes the target harness effective, releases the handoff holds
   and wakes each role once. Each target then runs `join` to record its session start and
   verifies its role, harness, and bound conversation. Reconcile the checkpoint, open questions,
   holds, inbox, and outstanding work. Honour independent holds and resume only approved work.
5. Verify the result in `handoff show ID` and `role check`. Report readiness, acceptance,
   completion, and session start separately, including any unavailable scope.

Before completion, `handoff cancel ID` keeps each role on its source harness, releases the
handoff holds and wakes each role. If targets performed work, verify scope, quiesce them through
the project's procedure and reconcile their work first. A completed transfer needs a separately
approved handoff to move ownership again.
