# Design

[Architecture](architecture.md) explains the model, source layers and session lifecycle.
The [simplification policy](https://github.com/andornaut/coordination-kit/blob/main/docs/design/simplification.md)
covers trust and upgrades. See [work records](https://github.com/andornaut/coordination-kit/blob/main/docs/work/README.md)
for individual decisions or [summaries](https://github.com/andornaut/coordination-kit/blob/main/docs/summaries/README.md)
for older decisions and known gaps by topic. The policy, work records and summaries are in the source repository.

| Area                              | Covers                                                                 | Topic docs                                                                            |
| --------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| [coordination](coordination.md)   | Session identity, role instructions, `check`, `work list` and `status` | [work files](../reference/work-files.md), [commands](../reference/commands.md)        |
| [messages](messages.md)           | Store messages: send, pull, close, wakes and the wake channel          | [messages](../reference/messages.md), [commands](../reference/commands.md)            |
| [registry](registry.md)           | The sessions, joining, send-time resolution and checks                 | [registry](../reference/registry.md)                                                  |
| [work-protocol](work-protocol.md) | Work items and their supporting records                                | [work files](../reference/work-files.md), [store](../reference/store.md#work-records) |
| [packaging](packaging.md)         | The CLI bundle, checks, CI, package contents, releases and the docs    | [development](../guides/development.md)                                               |
