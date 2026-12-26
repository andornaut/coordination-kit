# Architecture

Coordination Kit is the lowest layer: Delivery Kit and Workspace Kit build on it. It records who each agent crew
is, what it was asked and what it delivered, and builds on Git alone. The design areas in the
[design map](README.md) apply this model to one topic each.

## Model

| Concept   | Definition                                                                                                                                                                                              | Topic                                                      |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Workspace | The apps that one `coordination-kit.json` lists, with one registry and one store. Its directory is the root.                                                                                            | [coordination](coordination.md)                            |
| App       | The unit of identity: a product, a kit or a workspace at a directory inside a Git checkout. A project is usually one app, though one checkout can hold several. A standalone project is one app at `.`. | [coordination](coordination.md)                            |
| Crew      | A lasting position within one app, with its own inbox and work items. It is addressed as `APP` or `APP/CREW`, the one address shape that every command takes.                                           | [coordination](coordination.md)                            |
| Role      | What a crew is responsible for. An app's only crew covers the whole app; with several crews, each has one role, such as `build` or `review`. A role is not configured apart from its crew.              | [coordination](coordination.md)                            |
| Session   | A conversation of one harness, such as Claude or Codex. It acts as the one crew it joined; a plain shell is the operator.                                                                               | [coordination](coordination.md), [registry](registry.md)   |
| Lead      | The session that receives what is addressed to its crew: the first to join, unless another was promoted, whatever its harness. Messages about an item go to the session that works on it instead.       | [registry](registry.md)                                    |
| Registry  | The sessions of each crew, each a harness and a conversation.                                                                                                                                           | [registry](registry.md)                                    |
| Store     | The append-only journal, outside Git, of messages, questions, decisions, sessions and work transitions.                                                                                                 | [messages](messages.md), [work protocol](work-protocol.md) |
| Message   | A message the recipient takes from its inbox and closes once handled. Taking records delivery; handling is recorded separately.                                                                         | [messages](messages.md)                                    |
| Wake      | A notice without a payload that prompts a recipient to read its inbox.                                                                                                                                  | [messages](messages.md)                                    |
| Work item | `APP:WORK_ID`, described by a tracked work file. The store records its progress.                                                                                                                        | [work protocol](work-protocol.md)                          |

A workspace has one or more apps, an app has one or more crews, and a crew has any number of sessions, from any
harness:

```text
workspace
├── app dash                  a project with one crew
│   └── crew dash             covers the whole app
│       ├── session dash      claude, lead
│       └── session dash-2    codex
└── app shop                  a project with two crews
    ├── crew shop/build       role: build
    │   └── session shop-build
    └── crew shop/review      role: review
        └── session shop-review
```

Each command is a noun and a verb:

| To                                                            | Run                                              |
| ------------------------------------------------------------- | ------------------------------------------------ |
| Set up a workspace, or a project as an app                    | `init`                                           |
| Rename or remove an app                                       | `app rename`, `app retire`                       |
| Give an app another role, or rename one                       | `crew add`, `crew rename`                        |
| Add a session to a crew, or remove it                         | `crew join`, `crew leave`                        |
| See the crews of app X, their sessions and what harness leads | `crew list X`                                    |
| Make the Claude session lead app X, in every role             | `crew promote X --harness claude`                |
| Make the Claude session lead role Y of app X                  | `crew promote X/Y --harness claude`              |
| Message the Claude session of role Y of app X                 | `msg send --to X/Y --harness claude --body TEXT` |
| See every Codex session                                       | `crew list --harness codex`                      |
| Make one session lead its crew                                | `crew promote --session NAME`                    |

## Where records live

| Record                                                                           | Location                                                                                     | Why                                                                                                                                                                                                        |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `coordination-kit.json`, work files and their decisions                          | Tracked in Git                                                                               | They are the durable record of settled decisions and ideas. Most work is done by agents, so the knowledge a developer would carry in their head lives where a future agent can read the project's history. |
| Messages, wakes, questions, sessions, the registry and transactional work states | The store and registry in the ignored `.coordination-kit/` directory of the primary checkout | This state is transactional and has no value once the work ships.                                                                                                                                          |

An app that sets `workSync` also shares its work records with its other clones on a
[journal branch](../reference/work-files.md#journal-branch). See
[state](../reference/configuration.md#state) for the directory layout.

## Boundaries

Coordination Kit owns what needs a conversation ID: `crew join`, `crew list` and `crew check`. It
starts no process and manages no terminal pane; a launcher reads crew facts through `crew list`
and `question list` instead of the registry file.

Coordination Kit records no deployment: an item is done once `work close` sees it released. A
delivery runner sends notices with `msg send --from NAME --key KEY`, and Coordination Kit reads
none of its configuration or state. Project maintainers own configuration and pins.
