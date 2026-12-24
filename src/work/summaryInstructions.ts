// What `work summarize` tells the agent that writes the summaries.
import type { SummaryLimits } from "../core/configuration/config.ts";

export function summaryInstructions(limits: SummaryLimits, covers: string): string {
  return `Work docs record what was decided at one time. They pile up and contradict each other. A summary
states what holds now for one topic, so a newcomer reads it instead of the docs.

Authority, highest first: the code and the reference docs, a doc that closed later, a doc that closed
earlier, an existing summary. A work ID says when a doc was created, not when it closed. An existing
summary is a draft, never a source of truth.

1. Read every listed doc completely, in the listed order, then every existing summary.
2. Go through each line of the existing summaries and keep, change or remove it because of the docs.
   Look for lines the docs contradict without saying so: a component, command or rule that was
   replaced takes every statement about it along, also in other summaries.
   Then take each line that says what cannot, must not or only may happen, and look for docs that
   extend the same feature: a later doc often lifts a limit without naming it.
3. Add what the docs decided and still holds at their end. A decision that a later doc reverses never
   appears. Leave out criteria that ended with their change, such as conditions for one migration.
4. State only what holds now. Do not tell what was tried, replaced or removed. When a rule exists
   because an alternative failed, say so in its reason, in one clause.
5. Choose the topics from the material. Rename, split or merge files when the topics change. One file
   may have at most ${limits.maxFileKB} KB (of 1024 bytes) and all of them together at most ${limits.maxTotalKB} KB,
   without the index. When space runs out, shorten and merge first, then remove what
   matters least to someone who changes the project. Never drop the newest decision on a subject
   while an older one stays.
6. Check every line against the code and the reference docs, and correct or remove what no longer
   holds. Use another agent for this check when you can.
7. In files that stay, replace links to the listed docs with their plain IDs.

One file per topic in docs/summaries/, named after its title in lowercase with dashes:

---
title: Messages and wakes
read-when: You change sending, the inbox or how sessions are woken
updated: YYYY-MM-DD
---

## Current state

What exists now, in a few lines, with links to the reference docs.

## Decisions

- One rule that holds, its reason, and the work ID that decided it last (ck-0017).

## Limits

- One known gap or accepted rough edge that still exists (ck-0043).

Leave out an empty section. docs/summaries/README.md is the index. It links every summary, with its
read-when, and opens with exactly:

---
covers: ${covers}
---

Never invent a reason: without one in the docs, state the rule only. Leave out test counts, hashes,
rollout steps, release chores, host names, session IDs and home paths. Tell the user which existing
lines you changed or removed, with the work ID that caused it, and which you removed only for space.
`;
}
