# Coordination Kit documentation

Start with [Getting started](guides/getting-started.md) to set up a repository or join a shared
workspace.

Git holds `coordination-kit.json` and tracked work files. An app is a directory in a Git
checkout with one or more roles, addressed as `APP` or `APP/ROLE`. The coordination store records
messages, decisions, holds and work transitions outside Git. The registry maps roles to their
native conversations, each role works in a worktree derived from its app's directory, and a
session acts as the role it joined. The `work` commands
cover proposed items and work files alike. A wake prompts a recipient to check the inbox. The
recipient records handling separately from delivery.

- [Guides](guides/README.md) walk through setup, operation, development and upgrades.
- [Reference](reference/README.md) defines commands, configuration, work files and runtime contracts.
- [Design](design/README.md) records current requirements, boundaries and their rationale.
- [Work](https://github.com/andornaut/coordination-kit/blob/main/docs/work/README.md) indexes
  requests, decisions and outcomes in the source repository.

<a id="organize-project-documentation"></a>
<a id="audit-a-requirement"></a>
<a id="jump-input"></a>
<a id="plan-compaction"></a>

For adopter repositories, see [organizing documentation](guides/project-documentation.md),
[auditing requirements](guides/project-documentation.md#audit-a-requirement) and
[planning compaction](guides/project-documentation.md#plan-compaction) with `check`.
