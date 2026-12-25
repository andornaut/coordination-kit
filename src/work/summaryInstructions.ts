// What `summary start` tells the agent that writes the summaries.
import type { SummaryLimits } from "../core/configuration/config.ts";

export function summaryInstructions(limits: SummaryLimits): string {
  return `Work files, "docs" below, record what was decided at one time. They pile up and contradict each
other. A summary states what holds now for one topic, so a newcomer reads it instead of the docs.

Authority, highest first: the code and the reference docs, a doc that closed later, a doc that closed
earlier, an existing summary. A work ID says when a doc was created, not when it closed. An existing
summary is a draft, never a source of truth.

When summary start warns that a limit is close or exceeded, first ask the user whether to raise it,
and suggest a value. Set the answer under summaries of the app in coordination-kit.json. When it warns
that docs/README.md does not link the index, add the link in the style of that page.

Write in the directory named above, also when the project makes other changes in a worktree. Commit
nothing until the user has read the summaries. Run summary close before that: it completes the index
and the links the user reads, and Git restores the deleted docs when the user refuses. Only the store
records of the finished work do not come back. Until then, check reports an index without links and
summaries without a date: that is expected, so tell the checking agents.

1. Read every listed doc completely, in the listed order, then every existing summary. "named later
   by" lists newer docs that may have changed what a doc decided: check them, also those that stay.
   Many changes do not name the doc they change, and some have no doc at all, only a commit. Cite
   the newer doc, not one "superseded by" it. When a doc only shortens a fuller record, such as an
   older commit of itself, read that too.
2. Go through each line of the existing summaries and keep, change or remove it because of the docs,
   the code or a newer doc that stays.
   - Look for lines contradicted without being named: a component, command or rule that was replaced
     takes every statement about it along, also in other summaries.
   - Take each line that says what cannot, must not or only may happen, and look for what extends the
     same feature: later work often lifts a limit without naming it.
3. Add what the docs decided and still holds, each with its reason, which often stands in the evidence
   or risks of a doc. Where a later change reversed a decision, state the rule that holds now. Leave
   out criteria that ended with their change, such as conditions for one migration, and rules about
   the inside of another project's product, which belong in that project's docs. When the code
   contradicts a decision that nothing reversed, ask the user which holds, and until then record both
   under Limits.
4. Keep a line, old or new, only when a reader would change the project differently because of it: a
   reason, a constraint that spans parts of the project, or a known gap.
   - Current state says how the topic works from start to finish, also when a reference doc does. A
     reader of the summary alone must know the normal path. Describe what this repository does, not
     what one installation of it runs, and leave out values that only private configuration holds.
   - When a reference doc states the details, keep the rule and its reason and link the details.
   - State each rule once, in the topic whose reader would change it; other files link there.
   - Verify each line in the code as you write it, not from notes: later commits without a doc
     change rules too, and a reference doc often leaves out the exception. For "never", "only",
     "always" or "every", look for the exception and name it, or drop the word: most wrong lines are
     such claims. Search the draft for these words before the check. Take a reason from its source,
     not from memory.
   - State a setting of an outside service, such as required checks, only when you can read it there.
   - State only what holds now. Do not tell what was tried, replaced or removed, and do not name what
     no longer exists. When a rule exists because an alternative failed, say so in its reason, in one
     clause.
5. Choose the topics from the material. Rename, split or merge files when the topics change. Put the
   rules a change breaks most easily first, and group more than eight bullets under subheadings. One
   file may have at most ${limits.maxFileKB} KB and all of them together at most
   ${limits.maxTotalKB} KB, of 1024 bytes, without the index. While there is room, keep every rule
   that holds. When space runs out:
   - Cut repeats first, then lines that a linked page also states; find that page before you cut.
   - Keep reasons, known gaps and what happens on failure or in doubt.
   - A shortened line keeps every exception and condition, and a reason stays with the part it
     explains. Drop a whole line rather than its exception.
   - When a rule that holds and is stated nowhere else still does not fit, ask the user whether to
     raise the limit.
6. Have the result checked by other agents when you can, else check it yourself. While docs are left
   for the next run, the first check covers only the lines this run added or changed; the last run
   covers every line, old ones too. git show REVISION:PATH prints a deleted doc.
   - Tell each checking agent to judge the summaries as if the listed docs were already deleted.
   - One for about every five files to check treats every sentence as unproven and looks in the code,
     not in comments, for a case that breaks it, above all behind "never", "only", "always", "every",
     "such as" and any list. A comment proves a reason, but not what the code does. The sources of a
     line must together state all of it, the reason too: add the code or reference doc that is
     missing. Docs that stay may be cited, and deleted ones are in Git.
   - Correct what fails by narrowing or removing the claim. An exception added to save a line is
     often wrong itself: when you cannot verify it, remove the whole line. The wording a checker
     proposes is unproven too. Have every corrected line checked again, also after the last check.
   - The last check also looks for two lines that contradict or repeat each other across files.
   - One more compares the listed docs and the previous summaries, from Git, with the new files. It
     lists every rule, condition and reason that still holds and that neither the summaries nor any
     other doc states. Put each one back, or into the reference doc of its subject.
   - Tell the crew that owns a reference doc what is wrong or missing in it, when that is not you. A
     summary belongs to no crew: whoever changes a rule updates it.
7. List what the docs leave open, and record what is still open under Limits. A result that a doc says
   is recorded elsewhere, such as a rollout, is not open for that alone.
8. Compare each file with its title and read-when, and fix the one that is wrong.
9. Link the index from the project's readme and docs/work/README.md, which says to read the summaries
   first, that a doc closed later wins over them, and that one not closed is planned work. Link a
   summary from each design, reference or guide page whose reader needs its decisions or reasons, by
   repository URL from a page that is published without the summaries. Correct sentences that the
   deletion makes false, such as "each finished item has a file here".

One file per topic in docs/summaries/, named after its title in lowercase with dashes:

---
title: Messages and wakes
read-when: You change sending, the inbox or how sessions are woken
---

## Current state

How the topic works now, from start to finish, in a few sentences with links to the reference
docs.

## Decisions

- One rule that holds, its reason, and the work ID that decided it last (ck-0017).
- One rule whose detail stands in the code (ck-0021, [limits](../../src/limits.ts)).

## Limits

- One known gap or accepted rough edge that still exists (ck-0043).

Every bullet cites a work ID or links its source; one that joins a decision with a fact from the code
or a reference doc cites both. Leave out an empty section.

summary close writes the index docs/summaries/README.md, the dates and the links to the deleted docs:
do not edit them. It keeps the text of a replaced link: when that text promises what only the
deleted doc held, such as evidence, reword it. The "related" and "supersedes" of docs that stay may
keep naming deleted IDs. It changes this repository only: when you know of another one that links to
the deleted docs, tell its crew to link a commit that has them. summary close names each doc that no
summary cites, so expect it to refuse once per run. Confirm with --uncited those that the comparison
of step 6 accounted for, and read the others again.

Never invent a reason: without one in the docs, state the rule only. Leave out test counts, hashes,
rollout steps, release chores, host names, session IDs and home paths. Tell the user which lines
of the committed summaries you changed or removed, with the work ID that caused it, and which you
removed only for space.
`;
}
