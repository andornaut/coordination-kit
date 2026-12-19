# Coordination

Coordination Kit owns apps and roles, session identity, messaging, work records and candidate
review. The [architecture](architecture.md#model) defines apps, roles and addresses. The default
role of the app at `.` receives the store's
[reports](../reference/configuration.md#wake-failure-reports).

Identity comes only from the calling session's registry binding. A plain shell is the operator,
recorded as `coordination-kit/operator`, and may act on any record. Coordination Kit writes its
own reports as `coordination-kit/watchdog`. `msg send --from` is the one place a caller names its
sender, so a runner without a session can send as its own address: a configured role, or any other
well-formed address, recorded as a declared sender.

Instructions, the Markdown that describes a role's responsibilities, sit in an instructions root:
an app's own `instructionsRoot`, else the top-level one, else `docs/roles`. Each declared role has
its own instructions named after the role, and optional app instructions named after the app
apply to every role of the app. Coordination Kit reports the paths and checks that declared roles
have their instructions but never reads them, so their form stays with the tools that use them.
See [instructions](../reference/configuration.md#instructions).

`check` applies the work-file and documentation conventions to every configured app. `work list`
reads every app's work files at its local default branch, with no history walk, and derives one
milestone per item from front matter and store records. It lists the open items, and with
`--state closed` the closed history; `work show` prints one item's store record. `status` reads
the store and the configuration, with no Git: the pending questions, unread messages, active holds,
stale channel servers and wake pause that need attention.

Reference: [work files](../reference/work-files.md),
[work list](../reference/commands.md#work-list), [status](../reference/commands.md#status).
