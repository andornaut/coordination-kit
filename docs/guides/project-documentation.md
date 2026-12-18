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

Give consequential requirements explicit stable anchors, so links to them survive heading edits.

```markdown
<a id="jump-input"></a>

### Jump input

The game accepts a buffered jump on the first grounded frame.
```

Run [`check`](../reference/commands.md#check) for every configured app, or name one.

```sh
coordination-kit check
coordination-kit check gameplay-app
```

`check` reads the app's committed documentation at `HEAD` (`docs/` and its top-level Markdown
files) and reports its revision and whether tracked files differ from it (`dirty`). It reports
broken local links and anchors as problems. Links in finished work files are records and are not
checked. To audit a requirement, inspect the implementation and run a focused check or observe
the actual interaction. Record the Git revision, the requirement's anchor, the evidence and one
result.

| Result     | Meaning                                                                         |
| ---------- | ------------------------------------------------------------------------------- |
| Verified   | Evidence shows the behaviour matches the requirement.                           |
| Mismatch   | Evidence shows a difference between the behaviour and the approved requirement. |
| Unverified | Evidence is unavailable or insufficient. Record the next check.                 |
