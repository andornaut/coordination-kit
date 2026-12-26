// What `summary start` tells the agent that writes the summaries. A new rule needs the same problem
// in two projects or a blind comparison: see docs/guides/development.md.
import type { SummaryLimits } from "../core/configuration/config.ts";

export function summaryInstructions(limits: SummaryLimits): string {
  return `Work files record what was decided at one time. A summary states what holds now for one topic, so a
newcomer reads it instead of the work files listed above.

When sources disagree, the first of these wins: the code and the reference docs, a work file that
closed later, one that closed earlier, an existing summary. A work ID does not show when its file
closed. Write in the directory named above, and commit nothing before step 8.

1. Read every listed work file completely, in the listed order, then every existing summary. Check
   the work files after "named later by", also those that stay, and cite the newer one, not one
   "superseded by" it. Many changes name no work file, or are only a commit.
2. Choose the topics from the material. Rename, split or merge summaries when the topics change. One
   may have ${limits.maxFileKB} KB and all of them ${limits.maxTotalKB} KB, of 1024 bytes, without
   the index. When summary start warns about a limit, or a rule that holds does not fit, ask the
   user whether to raise it, and suggest a value for "summaries" of the project in
   coordination-kit.json.
3. Go through each line of the existing summaries and keep, change or remove it.
   - A component, command or rule that was replaced takes every statement about it along, in all
     summaries.
   - For each line that says what cannot, must not or only may happen, look for later work on the
     same feature: it often lifts a limit without naming it.
4. Add what the work files decided and still holds, in the format below. While there is room, keep
   every rule, reason and known gap that a reader needs to change the project.
   - Verify each line as you write it, in the code or the outside service it describes, not from
     notes. For "never", "only", "always" or "every", find the exception and name it, or drop the
     word: most wrong lines are such claims.
   - Give each rule its reason, often found in the evidence or risks of a work file or in a code
     comment. Never invent one: without a source, state the rule alone.
   - State only what holds now, not what was tried, replaced or removed. A reason may name a failed
     alternative in one clause.
   - State each rule once, in the topic whose reader would change it, and link to it elsewhere. Link
     the details that a reference doc has.
   - When the code contradicts a decision that nothing reversed, ask the user which one holds. Until
     then, state both under Limits, where you also put what the work files leave open and still is.
   - Leave out conditions that ended with their change, the inside of another project's product,
     what only one installation or private configuration has, test counts, hashes, rollout steps,
     release chores, host names, session IDs and home paths.
   - To save space, cut repeats first, then lines that you have found in a linked page. Keep known
     gaps and what happens on failure. Remove a whole line rather than its exception or reason.
5. Compare each summary with its title and read-when, and fix what is wrong. Then have other agents
   check the result when you can, else check it yourself. They judge as if the listed work files
   were already deleted.
   - First, one compares the listed work files and the committed summaries with the new ones. It
     lists every rule, condition and reason that still holds and that no summary or reference doc
     states. Put each one back, or into the reference doc of its subject.
   - Then one for about every five summaries treats every sentence as unproven and looks in the code
     for a case that breaks it, above all behind "never", "only", "always", "every", "such as" and
     any list. A code comment proves a reason, not behaviour. The sources of a line must together
     state all of it. When summary start says that work files are left for the next run, this check
     covers only the lines this run added or changed. The last or only run checks every line, also
     for contradictions and repeats across files.
   - Narrow or remove what fails. An added exception or a checker's wording is unproven too: verify
     it, or remove the line. Have restored and corrected lines checked again.
6. Link docs/summaries/README.md from the project's readme, docs/README.md and docs/work/README.md.
   The last one says to read the summaries first, that a work file closed later wins over them, that
   one not closed is planned work, and that whoever changes a rule updates its summary. Link a
   summary from each design, reference or guide page whose reader needs its decisions. Correct
   sentences that the deletion makes false, and tell the owner of a page that is not yours.
7. Run summary close. It writes the index, deletes the listed work files and replaces the links to
   them: do not edit the index or those links yourself. It names the work files that no summary
   cites: confirm with --uncited those that the comparison in step 5 accounted for, and read the
   others again.
8. After the last run, tell the user which lines of the committed summaries you changed or removed,
   with the work ID that caused it, and which you removed only for space. Commit once the user has
   read the summaries.

Each summary is one file in docs/summaries/, named after its title in lowercase with dashes:

---
title: Messages and wakes
read-when: You change sending, the inbox or how sessions are woken
---

## Current state

How the topic normally works, from start to finish, for a reader who has only this summary, in a few
sentences with links to the reference docs.

## Decisions

- One rule that holds, its reason, and the work ID that decided it last (ck-0017).

## Limits

- One known gap or accepted rough edge that still exists (ck-0043).

Every bullet cites a work ID or links its source; one that joins a decision with a fact from the
code cites both. Put the rules that a change breaks most easily first, and group more than eight
bullets under ### headings. Leave out an empty section.
`;
}
