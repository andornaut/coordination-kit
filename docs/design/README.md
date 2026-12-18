# Design

Start with the [architecture](architecture.md): the model, its concepts and the kits around it.
Each area below records the current requirements and rationale of one topic and keeps its work
table. Work records and conventions are in
[docs/work/](https://github.com/andornaut/coordination-kit/blob/main/docs/work/README.md). The
[simplification policy](https://github.com/andornaut/coordination-kit/blob/main/docs/design/simplification.md)
sets the trust and upgrade rules every area follows; it is in the source repository only.

| Area                              | Covers                                                                                 | Topic docs                                                                            |
| --------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| [coordination](coordination.md)   | Session identity, role briefs, `check`, `work list` and `status`                       | [libraries](../reference/libraries.md), [work files](../reference/work-files.md)      |
| [messages](messages.md)           | Store messages: send, pull, close, wakes and the wake channel                          | [messages](../reference/messages.md), [commands](../reference/commands.md)            |
| [registry](registry.md)           | The role registry, join, handoffs, send-time resolution and role checks                | [registry](../reference/registry.md)                                                  |
| [work-protocol](work-protocol.md) | Work items and their supporting records                                                | [work files](../reference/work-files.md), [store](../reference/store.md#work-records) |
| [packaging](packaging.md)         | The CLI bundle, public build APIs, checks, CI, package contents, releases and the docs | [libraries](../reference/libraries.md), [development](../guides/development.md)       |
