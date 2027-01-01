# Registry

The [registry](../reference/registry.md) lists the sessions at each address: a harness, a conversation ID and a
name unique in the root. The configuration names only addresses, and messages, questions and work items refer to
a session by its name, so a new conversation changes no other record. Each wake resolves its target from the
current registry, so a change applies to the next send.

A session joins with `session join`, or `session start` joins it before the launch.
A Claude `/clear` gives the session a new conversation ID; the session's first command records it
once the transcript proves the lineage. A session stays a member when it stops, so its next start
resumes; only `session remove`, `role remove`, or the removal or move of its project, removes it. `session stop` also
removes a one-off session whose work is finished.

An address has at most one session per harness, so an address and a harness name one session. Parallel
work in one harness goes to its subagents, to a one-off session for a [task](../reference/commands.md#one-off-tasks) or a
[work item](../reference/commands.md#one-off-sessions-for-work-items), which has its own address below the role's, or to
another role when it is a role of its own. A new
conversation takes the place of a stopped one, with its messages and items. The first to join leads until
`session lead` or `session start --lead` selects another, whatever the harness. Whether it runs is read
from the harness when needed, never stored. `session list` and `status` read the registry and send nothing.

Every role works in its project's primary checkout on the default branch. Item changes are made in a
worker worktree; the primary checkout is edited only for integration, fast-forwarding and bookkeeping.
A session therefore has no directory of its own to record. Its working directory is derived from the
project's `path`, which needs no command to change and cannot drift from the layout. See
[working directories](../reference/configuration.md#working-directories).

Reference: [registry](../reference/registry.md).
