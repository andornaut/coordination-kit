---
name: coordination-status
description: Answer ordinary-language progress, backlog, decision, and blocker questions for a standalone Coordination Kit project or shared workspace. Find the recorded work and report its owner, next action, and exact completion evidence.
---

# Coordination status

Use the project's pinned Coordination Kit CLI from the primary checkout, with `--root` or
`COORDINATION_KIT_ROOT` naming it. Read local refs and coordination records without fetching,
collecting inbox messages, recording decisions, or writing back. State when remote freshness is
unknown.

## Find the work

Use `work list "description"`. Prefer an exact `APP:WORK_ID` when supplied. For a `match`,
check the exact ID, app, kind and owner. If `ambiguous`, narrow the query or report the
plausible matches. If `no-match`, report the scope searched. An `unavailable` read leaves the
result unknown.

- Use `work show WORK` for the item's owner, recorded stage, store record and covering holds.
  A proposed item also shows its candidate and dependencies: follow `dependsOn` and any
  `dependencyReplacements` to find prerequisites that still need to land.
- Run `status [ADDRESS]`, with an app (`APP`) or role (`APP/ROLE`) when requested, for what
  needs attention: `pendingQuestions`, `unread`, `activeHolds` and `staleChannels`. Check store
  availability even when every list is empty.
- Run `work list` for the open items and the open `requests` without a work file, and
  `work list --closed --since T` for those closed at or after `T`, a date or a timestamp with a
  timezone. Check app and store availability even when the item list is empty.
- Read `question list --state pending` and `hold list --state active` for current decisions
  and holds, and `graph why DECISION` for a decision's history.

## Report the evidence

Lead with the work's owner, recorded stage, and next action, including the exact blocker or
question when known. Give each pending question's exact wording, options, owner, and thread
when available. Distinguish a proposal awaiting approval from a recorded pending question.
State when native prompt visibility is unknown.

Report READY, integration, exact-commit CI verification, and delivery as separate milestones.
For a proposed item, `ready` identifies the checked candidate; report forge review separately.
`merged` awaits verification and `landed` has `mergedSha` and `landingEvidence`. For a
work-file item, report the `finished` disposition alongside the separate READY, merged and
verified evidence. Report CI verified only when its evidence names the integrated commit.
Cite the `deployed` or `published` evidence when delivery applies, and mark unavailable
evidence as unknown.

For a general backlog, include every outstanding in-scope record regardless of age, including
records with missing files. Group by app and count each open unmatched request once. Join
linked requests to their work item by app and ID. Summarize recent completions separately from
`work list --closed --since T`. For a user-originated audit, add `--audit` to that command and
cite exact evidence from `work show WORK` or replacement IDs when available.
