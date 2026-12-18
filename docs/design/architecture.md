# Architecture

Coordination Kit is layer 1 of the [stack](../../README.md#stack). It records who each agent role
is, what it was asked and what it delivered, and builds on Git alone. The design areas in the
[design map](README.md) apply this model to one topic each.

## Model

| Concept   | Definition                                                                                                                                                              | Topic                                                      |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| App       | The unit of identity: a product, a kit or a workspace at a directory inside a Git checkout. One checkout can hold several apps; a standalone project is one app at `.`. | [coordination](coordination.md)                            |
| Role      | A position within an app, addressed as `APP` or `APP/ROLE`. Every command takes that one address shape.                                                                 | [coordination](coordination.md)                            |
| Session   | A native Claude or Codex conversation. It acts as the role it joined; a plain shell is the operator.                                                                    | [coordination](coordination.md), [registry](registry.md)   |
| Registry  | The binding of each role to its conversation on each harness.                                                                                                           | [registry](registry.md)                                    |
| Store     | The append-only journal, outside Git, of messages, questions, holds, decisions, sessions and work transitions.                                                          | [messages](messages.md), [work protocol](work-protocol.md) |
| Message   | An original the recipient collects from its inbox and closes once handled. Collection records delivery; handling is recorded separately.                                | [messages](messages.md)                                    |
| Wake      | A notice without a payload that prompts a recipient to collect its inbox.                                                                                               | [messages](messages.md)                                    |
| Work item | `APP:WORK_ID`, proposed in the store or described by a tracked work file. One `work` command family covers both.                                                        | [work protocol](work-protocol.md)                          |

Git holds `coordination-kit.json` and the work files. The store and the registry live in the
ignored state directory of the primary checkout; see [state](../reference/configuration.md#state)
for the layout.

## Kits in the stack

Ownership between the kits follows what a fact needs. Anything that needs a conversation ID
belongs to Coordination Kit: `join`, `role list`, `role check` and handoffs. Anything that needs a
process or a terminal pane belongs to Workspace Kit, which reads role facts through `role list`
and `question list` instead of the registry file.

Delivery Kit owns delivery configuration, checks, deployment, runner state and its schedule. Its
runner sends notices with `msg send --from delivery-kit --key KEY` and records deployment with
`work commit WORK SHA --stage deployed|published`. Coordination Kit reads no Delivery Kit
configuration or runner state. Project maintainers own configuration and pins. Each kit supports
standalone installation.
