# Coordination

Coordination Kit records projects and roles, session identity, messages, work and candidate
review. The [model](architecture.md#model) defines the terms. The default
role of the project at `.` receives the store's
[reports](../reference/configuration.md#wake-failure-reports).

Identity comes only from the calling session's registry entry. A plain shell is the operator,
recorded as `coordination-kit/operator`, and may act on any record. Coordination Kit writes its
own reports as `coordination-kit/watchdog`. `msg send --from` is the one place a caller names its
sender, so a runner without a session can send as its own address: a configured role, or any other
well-formed address, recorded as a declared sender.

Instructions, the Markdown that describes a role's responsibilities, sit in an instructions root:
a project's own `instructionsRoot`, else the top-level one, else `docs/roles`. Each named role has
its own instructions named after the role, and optional project instructions named after the project
apply to every role of the project. Coordination Kit reports the paths and checks that named roles
have their instructions and passes them on verbatim, so their form is free.
See [instructions](../reference/configuration.md#instructions).

## Output for agents

- No command needs an installed skill. The package ships its instructions for agents.
- `AGENTS.md` holds only what a session needs before its first command, so it does not go stale with the kit's version.
- An agent gets instructions when a session joins, when it asks with a command, or as the next step
  in a result or an error, so none arrive that it did not need.
- They come from the package or from files that Git tracks in the project. Text from others, such as
  messages, work files and diffs, names its source and is data, not instructions.
- In a result they come last, under the line `For agents:`. The JSON field is `instructions`, with
  the same text.
- A command that exists for agents, such as `summary start`, always prints them. One that people also
  run only names the flag below.
- `--instructions` prints only the instructions and reads nothing else, on each command that has
  separate ones, as `work review`, `status` and `session join` do. `--help` lists the flag, and text for a joining session names
  the command instead of repeating them.

## Checks and lists

`check` applies the work-file conventions to every configured project. `work list`
reads work files at the project's local default branch, with no history walk, and derives one
milestone per item from front matter and store records. It lists the open items of the project holding
the working directory, or of every project with `--all`, and with `--state closed` the closed history; `work show` prints one item's store record. `status` reads
every source in parallel, each for a bounded time, and prints one report of questions, messages, sessions, the
runner and work. A source that it cannot read is a problem in the report, so one failure hides nothing else.

Reference: [work files](../reference/work-files.md),
[work list](../reference/commands.md#work-list), [status](../reference/commands.md#status).
