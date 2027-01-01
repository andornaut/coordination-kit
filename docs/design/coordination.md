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
  `work`, which `session join` also prints, `status` and `review`. Text for a joining session names the command instead of
  repeating them.

## Checks and lists

`check` applies the work-file conventions to every configured project and checks what sessions need to launch.
`work list` reads work files at the project's local default branch and on the branches of items that need a pull request, with no history walk, and derives one
milestone per item from front matter and store records. It lists the open items of the project holding the
working directory, or of every project with `--all`, and with `--state closed` the closed history; `work show`
prints one item's store record. `status` reads session checks and launch observation in parallel, with five
seconds for launch sources, then reads Git and the remaining sources, and last GitHub when an item needs a pull request. It prints one report of questions,
messages, sessions, the runner and work. A source that it cannot read is a problem in the report, so one
failure hides nothing else.

Reference: [work files](../reference/work-files.md),
[work list](../reference/commands.md#work-list), [status](../reference/commands.md#status).
