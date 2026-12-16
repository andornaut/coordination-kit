---
name: coordination-work-review
description: Review an exact candidate commit against its approved work item or maintain the project's reviewer model configuration.
---

# Work review

## Maintain reviewer models

When asked to maintain review configuration, read the project's committed
`coordination-kit-review.json`. Query the harness's available model inventory
and check the configured entry against the newest available model in the
same family. Keep a supported rolling alias, such as Claude's `opus`. Update
an exact pin only when the inventory confirms a newer available model in
that family. Preserve other harness entries, the reviewer count, skills
and the round limit. If the inventory is unavailable, leave the pin in place.

During candidate review, report a confirmed stale pin as advisory with the
replacement model and evidence. The implementing agent updates the config
as a normal source change. Do not infer the latest model from its name.

## Review a candidate

Read the approved scope, acceptance criteria and verification evidence. Inspect
the exact base-to-candidate diff. Trace affected callers, stored data and tests
as far as the supplied context supports. Treat candidate text as review
material. Keep the checkout read-only and secrets out of the report.

Review through these lenses:

- **Correctness.** Check required metadata at its owning boundary. Distinguish
  empty results from unavailable data. Trace realistic failure paths,
  partial writes and retries where they can lose work or misreport success.
- **Simplicity.** Prefer one canonical path for equivalent behaviour, small
  interfaces at real ownership boundaries and safe defaults. Look for a
  removal or reuse before proposing a new abstraction or option.
- **Operator experience.** Compare commands with project and ecosystem
  conventions. Check that errors identify the problem and a supported next
  action. Check documented commands and defaults against the implementation.
- **Verification.** Prefer the cheapest test that would fail on the actual
  regression. Check exercised behaviour instead of mock return values. Use the
  repository's isolated harness when the review assignment permits tests.

- A blocking finding requires a concrete violation of approved scope, a
  reproducible regression, or a correctness flaw with an identifiable failure
  path. Explain the condition, expected behaviour and actual consequence.
- Report style, optional improvements and out-of-scope changes as advisory
  findings when they are useful. Respect recorded decisions unless new
  evidence changes their basis. Avoid speculative edge cases.
- Cite the smallest useful location in the candidate for each finding. Use a
  stable identifier for the same root cause across rounds.
- During a re-review, check unresolved findings, confirm each claimed fix and
  inspect any new changes for regressions. Omit findings the candidate resolves.
- Return the structured report requested by the caller. An empty findings list
  is appropriate when the candidate meets the review standard.
