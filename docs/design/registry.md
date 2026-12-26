# Registry

The [registry](../reference/registry.md) lists each crew's sessions: a harness, a conversation ID
and a name unique in the root. Configuration and events name crews and sessions, never conversation
IDs, so a new conversation changes no other record. Each wake resolves its target from the current
registry, so a change applies to the next send.

A session joins with `crew join`, or a launcher joins it with `crew join --harness --conversation`.
A Claude `/clear` gives the session a new conversation ID; the session's first command records it
once the transcript proves the lineage. A session stays a member when it stops, so its next start
resumes; only `crew leave` removes it.

A crew has at most one session per harness, so an app, a crew and a harness name one session. Parallel work
in one harness goes to its subagents, or to another crew when it is a role of its own. A new conversation
takes the place of a stopped one, with its messages and items. The first
to join leads the crew until `crew transfer` chooses another, whatever the harness. Whether it runs is read from the harness when needed, never
stored. `crew list` and `crew check` read the registry and send nothing.

Every crew works in its app's primary checkout on the default branch, and changes are made in a
worker worktree per work item, so a session has no directory of its own to record. Its working
directory is derived from the app's `path`, which needs no command to change and cannot drift from
the layout. See [crew directories](../reference/configuration.md#crew-directories).

Reference: [registry](../reference/registry.md).
