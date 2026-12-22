---
name: workspace-handoff
description: Move workspace roles between Claude, Codex and Vibe on the user's handoff request from either harness. Coordinate opening, target admission, parking, completion and cancellation. Not for recovering a role on its current harness (Coordination Kit's coordination-session skill).
---

# Workspace handoff

`ck`, `dk` and `wk` run each kit installed at the workspace root:
`node ROOT/node_modules/@andornaut/KIT/dist/cli.js --root ROOT`. Coordination Kit's
[coordination-session](https://github.com/andornaut/coordination-kit/blob/main/skills/coordination-session/SKILL.md)
skill owns identity and handoff records. Workspace Kit's
[handoff target steps](https://github.com/andornaut/workspace-kit/blob/main/docs/guides/operations.md#prepare-a-handoff-target)
define launch and verification. `wk start` installs this skill.

## Request

A request such as "hand off to Codex" authorizes the transfer through completion.
Open, join, ready, send and complete are internal steps of that request.

- At the workspace coordinator, a bare request moves every registered role still on another
  harness. In an individual role, a bare request moves that role. An explicit app scope moves its
  roles still on another harness. Resolve the exact addresses with `ck role list`; clarify only an
  ambiguous scope or target harness. For Vibe use the harness selector `mistral`.
- Check the target's ability and quota to run. Recover a source without AI credits from durable
  records.
- Preserve uncommitted work, pending questions, independent holds and runner gates. Never answer
  or close another owner's question. Inspect `ck handoff show` before opening. Resume an existing
  handoff only when its scope and target match the request. Recheck `ck handoff show ID` before
  each phase. The workspace coordinator's target coordinates the transfer when selected; otherwise
  the first exact role address in sorted scope coordinates it. Other targets handle their own
  acceptance and readiness.

## Prepare

1. **Push from the source.** The bound source opens the requested handoff with
   `ck handoff open --harness HARNESS ADDRESS...` and prepares the targets. The source parks its
   own role at a safe boundary, sending a short missing-context note once if needed.
2. **Pull from the target.** Use the existing open handoff, if any. To open one from an unjoined
   target on the user's authorization, run `wk handoff-open --harness HARNESS ADDRESS...` with
   the exact explicit role addresses. From a Vibe session, use the sanctioned operator-side
   launcher outside that process ancestry, such as the workspace coordinator. Join the current
   exact target, then use the same remaining steps as a source push.
3. Inspect targets with `wk status --handoff ID`. Resume registered targets with `wk start --handoff ID`;
   `wk start --handoff ID --new` starts fresh Claude or Vibe targets. Prepare a fresh Codex target
   as the handoff target steps describe. Reuse an already-running exact target. Start the workspace
   coordinator's target, the root app's role, last when launching several roles.
4. Newly launched targets receive the held startup instructions as their first prompt, a Claude
   target once it reaches its checkout.
   Use the current agent when the request is already in the exact target. For a fresh Codex target,
   prepare and start its native client with the initial prompt as the handoff target steps describe.
   A Claude or Codex target runs `ck role join ADDRESS` before send. A managed Vibe target joins
   through its configured native `session_start` hook. If an existing Vibe session lacks the
   target binding, use the managed launcher to prepare or resume a target. Preserve an unverified
   live frontend and report the missing native step if this cannot be done safely. Each target keeps
   the handoff hold. Verify
   the recorded target conversation and live frontend, pane, checkout, launch mode and remote
   configuration. Follow the
   [native project verification steps](https://github.com/andornaut/workspace-kit/blob/main/docs/guides/operations.md#verify-native-project-membership)
   for the exact conversation, retaining its registered checkout. Preserve any live target whose
   ownership or ability to act cannot be verified;
   report the specific missing client step.
5. Each target asks its source once for context that cannot be reconstructed from the durable
   state, such as an immediate unresolved action or an unrecorded prompt, if the source can act.
   Use `ck msg send --to ADDRESS` before readiness. A Vibe source collects its inbox manually.
   A responsive source parks its workers at a safe boundary, leaves any needed note open under
   `handoff-note-ID` as coordination-session describes, and runs `ck handoff ready`. A source with
   no additional context can mark ready directly. Wait at most two minutes for context and readiness
   with `ck handoff wait ID --until ready --timeout 2m`. Recover outstanding parked or ended sources
   as below. If a source has active work or an in-flight operation, wait only for its actual safe
   boundary, preserving the frontend and operation. A delayed reply or missing native wake is not
   evidence that the source is parked.

### Recovery prepare

Recovery uses the same transfer authorization. Inspect the source read-only with `wk status ADDRESS`
(and its native pane where available), `git worktree list`, `git status`, `ck work list` and
`ck status ADDRESS`. Check for active writers and pending operations. If the source is idle, ended
or otherwise verified unable to continue acting, the transfer can proceed without source AI work.
When its state is unknown or work remains in flight, resolve the specific blocker at a safe boundary.

- Keep its existing branches, worktrees and files. If uncommitted tracked changes need a separate
  durable snapshot, use `git stash create` and `git branch handoff-wip/ROLE-DATE SHA`. Record untracked
  paths without touching the tree. Record any unrecorded visible prompt with exact text and options.
- The target reconstructs its work and holds from the records. Send a note only for additional
  context. Use the existing work or question record or a separate `handoff-recovery-ID` note,
  recording new WIP paths or branch when needed. Keep this separate from the optional source note.
- Once the source is verified ended or safely parked, its target runs `ck handoff ready ADDRESS`.
  For a different role, record readiness through the authorized operator or coordinator after the
  same verification. Leave the source quiescent until completion or cancellation.

## Send

1. Once every role has a joined target and is ready, the target coordinating the handoff rechecks
   scope, bindings and acceptance.
2. When `workspace-kit.json` sets `delivery.managed`, deliver each selected delivery app whose `main`
   is ahead of `origin/main` with `dk delivery ship APP --key KEY`, repeating the key until the receipt
   reports the outcome. Route a failed check durably to the app's owner for handling on its effective
   harness. Keep existing delivery controls and stop the runner only if the user asks.
3. The coordinating target runs `ck handoff send ID`.

## Complete

1. Recheck scope, bindings and acceptance. The coordinating target runs `ck handoff complete ID`,
   which starts each accepted target's session and releases its handoff holds.
2. Each target collects its inbox (`ck msg inbox`, explicitly in Vibe), reads any source note,
   rebuilds the role's state from durable records and presents recorded pending questions again.
   Resume authorized work as its own remaining holds and gates allow.
3. Exit each source frontend normally at an idle boundary, preserving any pending prompts. `wk stop`
   now selects the target. A moving coordinator's source exits last.
4. After a completed Codex handoff, run `wk start --handoff ID` from outside the selected target panes
   at an idle boundary (another session or a plain shell). This preserves or relaunches the exact
   accepted target with the configured launch mode and remote socket. Reconcile any reported blocked
   target as the handoff target steps describe, then retry. Verify any requested native project
   with `wk project-check --project ID ADDRESS...` using its existing UUID and exact effective Codex
   addresses. Preserve existing membership and report any needed explicit reconciliation. Run
   `wk project-assign --project ID ADDRESS...` only when the operator requests that assignment
   and the required stable Coordination Kit release is installed.
5. Restart a stopped runner with `wk start --all` and check the next delivery with `dk status`.
   Report the effective harness and exact conversation, and any remaining concrete blocker.

## Cancel

If the transfer is cancelled before completion, an authorized coordinator or operator runs
`ck handoff cancel ID` to keep each role on its source. Reconcile any parked or ended source and
exit each started target normally in its pane when idle (`wk stop` selects the registered source).
Restart a stopped runner with `wk start --all`.
