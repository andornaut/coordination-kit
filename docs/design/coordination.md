# Coordination

Coordination Kit owns apps and crews, session identity, messaging, work records and candidate
review. The [architecture](architecture.md#model) defines apps, crews and addresses. The default
crew of the app at `.` receives the store's
[reports](../reference/configuration.md#wake-failure-reports).

Identity comes only from the calling session's registry entry. A plain shell is the operator,
recorded as `coordination-kit/operator`, and may act on any record. Coordination Kit writes its
own reports as `coordination-kit/watchdog`. `msg send --from` is the one place a caller names its
sender, so a runner without a session can send as its own address: a configured crew, or any other
well-formed address, recorded as a declared sender.

Instructions, the Markdown that describes a crew's responsibilities, sit in an instructions root:
an app's own `instructionsRoot`, else the top-level one, else `docs/crews`. Each declared crew has
its own instructions named after the crew, and optional app instructions named after the app
apply to every crew of the app. Coordination Kit reports the paths and checks that declared crews
have their instructions but never reads them, so their form stays with the tools that use them.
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
  separate ones, as `work review` and `crew join` do. `--help` lists the flag, and text for a joining session names
  the command instead of repeating them.

## Checks and lists

`check` applies the work-file conventions to every configured app. `work list`
reads work files at the app's local default branch, with no history walk, and derives one
milestone per item from front matter and store records. It lists the open items of the app holding
the working directory, or of every app with `--all`, and with `--state closed` the closed history; `work show` prints one item's store record. `status` reads
the store and the configuration, with no Git: the pending questions, unread messages,
stale wake servers and wake pause that need attention.

Reference: [work files](../reference/work-files.md),
[work list](../reference/commands.md#work-list), [status](../reference/commands.md#status).
