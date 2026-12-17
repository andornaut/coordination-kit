# Design

This directory records the kit boundaries, design rationale and current requirements. Its
Markdown files are organized by topic. Each area keeps its work table or links to it.
See the [documentation index](../README.md) for operating guides. Work records and conventions are in
[docs/work/](https://github.com/andornaut/coordination-kit/blob/main/docs/work/README.md).

| Area                              | Covers                                                                                 | Topic docs                                                                                                           |
| --------------------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| [coordination](coordination.md)   | The kit boundary with delivery-kit, shared utilities and the work files                | [libraries](../reference/libraries.md), [work files](../reference/work-files.md)                                     |
| [messages](messages.md)           | Store messages: send, pull, close, wakes and the Claude channel                        | [messages](../reference/messages.md), [commands](../reference/commands.md)                                           |
| [registry](registry.md)           | The role registry, harness selection, send-time resolution and readiness               | [registry](../reference/registry.md)                                                                                 |
| [work-protocol](work-protocol.md) | Approved work and its supporting records                                               | [work files](../reference/work-files.md), [store](../reference/store.md#work-records)                                |
| [packaging](packaging.md)         | The CLI bundle, public build APIs, checks, CI, package contents, releases and the docs | [libraries](../reference/libraries.md), [upgrading](../guides/upgrading.md), [development](../guides/development.md) |
