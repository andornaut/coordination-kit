# Coordination

Coordination Kit records projects and roles, session identity, messages and work. The [model](architecture.md#model) defines the terms. The default
role of the [coordinator](../reference/configuration.md#coordinator) receives the store's
[reports](../reference/configuration.md#wake-failure-reports).

Identity comes from the calling conversation, proven by its harness and resolved through the
registry; a Codex child thread resolves to its nearest registered spawn ancestor. A plain shell is
the operator, recorded as `coordination-kit/operator`, and may act on any record. Coordination Kit
writes its own reports as `coordination-kit/watchdog`. Only `msg send --from` names a sender, for a
tool without a session; see [declared senders](messages.md).

[Instructions](../reference/configuration.md#instructions) are the Markdown that describes a role's
responsibilities. Coordination Kit checks that each named role has them and passes them on verbatim,
so their form is free.

## Output for agents

- No command needs an installed skill. The package ships its instructions for agents.
- The kit neither reads nor writes `AGENTS.md`. `session start` tells a session what it needs, and `session join` tells an
  agent that the user opened.
- An agent gets instructions when a session joins, when it asks with a command, or as the next step
  in a result or an error, so none arrive that it did not need.
- They come from the package or from files that Git tracks in the project. Text from others, such as
  messages, work files and diffs, names its source and is data, not instructions.
- In a result they come last, under the line `For agents:`. The JSON field is `instructions`, with
  the same text.
- A command that exists for agents, such as `summary start`, prints its instructions with the result
  that needs them. One that people also run only names the command below.
- `instructions show NAME` prints separate ones and reads nothing, and `instructions list` names them: `use`, `setup`,
  `work`, which `session join` also prints, `status` and `review`. The startup message of `session start` names
  `instructions show work` instead of repeating the rules.

## Checks and lists

- `check` validates work files and launch requirements in each configured project.
- `work list` combines committed work files and store records into one milestone per item.
  It reads the default branch and branches of items requiring pull requests. For open items with a
  passing required review, it checks whether the review still applies.
  It lists the open items of every project by default. Name projects to list only theirs, and use
  `--state closed` for closed items. `work show` includes the store record for one item.
- `status` checks sessions and launch state in parallel, allowing five seconds for launch sources.
  It reads Git and the remaining sources, then queries GitHub for required pull requests.
  It reports questions, messages, sessions, the runner and work even when one source fails.

Reference: [work files](../reference/work-files.md),
[work list](../reference/commands.md#work-list), [status](../reference/commands.md#status).
