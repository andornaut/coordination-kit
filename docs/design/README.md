# Design

Start with the [architecture](architecture.md): the model, the source layers and how sessions are run.
Each area below records the current requirements and rationale of one topic. Work records and conventions are in
[docs/work/](https://github.com/andornaut/coordination-kit/blob/main/docs/work/README.md); what
older ones decided, with its reasons and known gaps, is in the
[summaries](https://github.com/andornaut/coordination-kit/blob/main/docs/summaries/README.md). The
[simplification policy](https://github.com/andornaut/coordination-kit/blob/main/docs/design/simplification.md)
sets the trust and upgrade rules every area follows; it is in the source repository only.

| Area                              | Covers                                                                 | Topic docs                                                                            |
| --------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| [coordination](coordination.md)   | Session identity, role instructions, `check`, `work list` and `status` | [work files](../reference/work-files.md), [commands](../reference/commands.md)        |
| [messages](messages.md)           | Store messages: send, pull, close, wakes and the wake channel          | [messages](../reference/messages.md), [commands](../reference/commands.md)            |
| [registry](registry.md)           | The sessions, joining, send-time resolution and checks                 | [registry](../reference/registry.md)                                                  |
| [work-protocol](work-protocol.md) | Work items and their supporting records                                | [work files](../reference/work-files.md), [store](../reference/store.md#work-records) |
| [packaging](packaging.md)         | The CLI bundle, checks, CI, package contents, releases and the docs    | [development](../guides/development.md)                                               |
