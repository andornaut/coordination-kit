---
covers: ck-0001 to ck-0018, ck-0020 to ck-0132, wk-0001 to wk-0036
---

# Summaries

| Summary                                                                             | Read when                                                                                                                      |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| [Storage and history](storage-and-history.md)                                       | You change the store, its layout, journal replay or pruning                                                                    |
| [Messages and wakes](messages-and-wakes.md)                                         | You change sending, reading, closing or how unread messages wake a recipient                                                   |
| [Sessions and channels](sessions-and-channels.md)                                   | You change caller identity, joining, `/clear` handling, the wake server or how sessions are checked                            |
| [Work and questions](work-and-questions.md)                                         | You change work files, work commands, questions, initialization or closing                                                     |
| [Status and work list](status-and-work-list.md)                                     | You change the status command, work list or how an item's milestone is derived                                                 |
| [CLI, packaging and source structure](cli-packaging-and-source-structure.md)        | You change commands, configuration, exports, docs, module layout, tests or checks                                              |
| [Startup instructions](startup-instructions.md)                                     | You change what a session is told at its start, after `/clear`, or when its role or the kits change                            |
| [Start, stop and recovery](start-stop-and-recovery.md)                              | You change `session start`, `session stop`, `session restart`, directory trust or what a crash leaves behind                   |
| [Session groups and working directories](session-groups-and-working-directories.md) | You change where Claude launches, the move to the working directory, `session regroup` or a session's group in its app         |
| [Sessions and roles](sessions-and-roles.md)                                         | You change how sessions are selected, named, identified, verified or shown as blocked                                          |
| [Setup, commands and docs](setup-commands-and-docs.md)                              | You change `init`, the setup skill, options, output, exit codes, the docs or the tests                                         |
| [Kits and delivery runner](kits-and-delivery-runner.md)                             | You change how sessions reach the store, the calls to Delivery Kit, its supported versions, wake pauses or the delivery runner |
| [Codex, Vibe, Pi and Pi Roam](codex-vibe-pi-and-pi-roam.md)                         | You change what is specific to a harness other than Claude, or add a harness                                                   |
