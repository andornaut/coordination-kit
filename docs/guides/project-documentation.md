# Project documentation

## Organize project documentation

Link the project README to `docs/README.md`. Use the latter as a short map of the
current requirements, technical design and work history.

```text
README.md                    project overview and entry points
docs/
  README.md                  documentation map
  guides/
    README.md                setup and workflow map
    getting-started.md       setup and first use
  reference/
    README.md                lookup map
    <topic>.md               commands, configuration or work-file format
  design/
    README.md                current requirements and design areas
    <topic>.md                rules and rationale for a topic
  work/
    README.md                conventions and routes to work records
    <id>.md                   one request, its decisions and outcome
    index/<area>.md           optional topic work table
```

When one checkout holds several apps, each app keeps this layout under its configured `path`.

- Put current requirements and rationale under `docs/design/` or in one clearly linked
  authoritative document. Choose topic names that suit the project. Games can keep a
  full rulebook under `docs/design/gameplay/`. A small topic can be one file.
- Keep historical work items at their existing `docs/work/<id>.md` paths. Move long tables to
  `docs/work/index/<area>.md` and link to the table from the design area. Existing inline
  tables remain valid.
- Give each rule or procedure one authoritative page. Link to it from navigation, setup
  guides, local agent instructions and skills, with a short cue about when to use it.
- For a changed or reverted requirement, update its authoritative text and link the new
  decision to its predecessor with `supersedes`. For a documentation correction, verify
  the approved requirement before editing.

## Audit a requirement

Give consequential requirements explicit stable anchors with the `rule-` prefix.
An optional `Evidence:` line links the implementation, authored data or tests. A
backticked work ID or decision ID on that line links the source of the decision.

```markdown
<a id="rule-jump-input"></a>

### Jump input

The game accepts a buffered jump on the first grounded frame.

Evidence: [Jump input tests](../../tests/input.test.ts), `game-0010/D1`.
```

Run [`check`](../reference/commands.md#check) for every configured app, or name one.

```sh
coordination-kit check
coordination-kit check gameplay-app
```

`check` reads the app's committed documentation at `HEAD` (`docs/` and its top-level Markdown
files) and reports its revision and whether tracked files differ from it (`dirty`). It reports
broken local links, anchors and work references and duplicate rules as findings, and lists each
marked rule as unverified in `rules`. Links in finished work files are records and are not
checked. Inspect the implementation and run a focused check or observe the actual interaction.
Record the same Git revision, rule ID, evidence and one result for each rule.

| Result     | Meaning                                                                         |
| ---------- | ------------------------------------------------------------------------------- |
| Verified   | Evidence shows the behaviour matches the requirement.                           |
| Mismatch   | Evidence shows a difference between the behaviour and the approved requirement. |
| Unverified | Evidence is unavailable or insufficient. Record the next check.                 |

## Plan compaction

`check` also lists shortening candidates in each app's `candidates`: finished work items for
owner review, design index tables that could move to `docs/work/index/<area>.md`, and passages
marked as retired. It changes nothing. To mark a retired passage, put
`<!-- compact: superseded by game-0010 -->` immediately before its heading and cite the replacement
work item. The marker counts only when that item is `done` and has an `approved` field. Check live
work, acceptance, retained evidence and inbound links before shortening a finished record.

Summarize eligible scope, criteria and outcomes in place. Preserve front matter, decision lines,
referenced headings and a link to the full original record at its Git revision. Apply the
approved edits through the project's normal review path and run `check` again.
