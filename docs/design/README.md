# Design

This directory records the kit boundaries, design rationale and current requirements. Its
Markdown files are organized by topic. Each area keeps its work table or links to it.
See the [documentation index](../README.md) for operating guides. Work records and conventions are in
[docs/work/](https://github.com/andornaut/coordination-kit/blob/main/docs/work/README.md). The
[simplification policy](https://github.com/andornaut/coordination-kit/blob/main/docs/design/simplification.md)
sets the trust and upgrade rules every area follows; it is in the source repository only.

| Area                              | Covers                                                                                 | Topic docs                                                                                                           |
| --------------------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| [coordination](coordination.md)   | Apps, identity, kit ownership and the work files                                       | [libraries](../reference/libraries.md), [work files](../reference/work-files.md)                                     |
| [messages](messages.md)           | Store messages: send, pull, close, wakes and the wake channel                          | [messages](../reference/messages.md), [commands](../reference/commands.md)                                           |
| [registry](registry.md)           | The role registry, join, handoffs, send-time resolution and role checks                | [registry](../reference/registry.md)                                                                                 |
| [work-protocol](work-protocol.md) | Work items and their supporting records                                                | [work files](../reference/work-files.md), [store](../reference/store.md#work-records)                                |
| [packaging](packaging.md)         | The CLI bundle, public build APIs, checks, CI, package contents, releases and the docs | [libraries](../reference/libraries.md), [upgrading](../guides/upgrading.md), [development](../guides/development.md) |
