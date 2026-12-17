# Coordination Kit documentation

Start with [Getting started](guides/getting-started.md) to set up a repository or join a shared
workspace.

Git holds configuration and tracked work files. The coordination store records messages,
decisions, holds and work transitions outside Git. The registry maps roles to their native
conversations and worktrees. Use `task` for standalone work and `work` for shared
work files. A wake prompts a recipient to check the inbox. The recipient records handling
separately from delivery.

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
[planning compaction](guides/project-documentation.md#plan-compaction).
