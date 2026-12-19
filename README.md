# Coordination Kit

[![CI](https://github.com/andornaut/coordination-kit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/andornaut/coordination-kit/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/andornaut/coordination-kit)](https://github.com/andornaut/coordination-kit/releases/latest)
[![MIT licence](https://img.shields.io/github/license/andornaut/coordination-kit)](LICENSE)

Coordination Kit is a CLI that records the messages, decisions, session bindings and work of agent
roles across one Git repository or the apps of a shared workspace.

## Stack

| Layer | Project                                                               | Builds on                                     | Provides                                                      |
| ----- | --------------------------------------------------------------------- | --------------------------------------------- | ------------------------------------------------------------- |
| 4     | [Games Workspace](https://github.com/andornaut/games-workspace)       | Workspace Kit, Delivery Kit, Coordination Kit | The games workspace: roles, shared policies and operations    |
| 3     | [Workspace Kit](https://github.com/andornaut/workspace-kit)           | Delivery Kit, Coordination Kit                | Agent sessions in tmux, instructions and the runner lifecycle |
| 2     | [Delivery Kit](https://github.com/andornaut/delivery-kit)             | Coordination Kit                              | Scheduled, gated delivery of each app                         |
| **1** | **[Coordination Kit](https://github.com/andornaut/coordination-kit)** | **None**                                      | **Roles, registry, messages, wakes and work records**         |

## Get started

<a id="install-and-pin"></a>
<a id="start-an-assigned-task"></a>
<a id="find-work-by-description"></a>
<a id="clean-up-agent-owned-resources"></a>

1. Install Node, Git and `flock`.
2. Download and verify a [release](https://github.com/andornaut/coordination-kit/releases).
3. Run `init` in a new standalone project, or `role join` your role in an existing workspace.

[Getting started](docs/guides/getting-started.md) walks through each step.

## Safety

- Coordination Kit trusts every caller that can reach the workspace. A shell without an agent
  session acts as the operator, which may act on any record, and any caller can read every
  message. Restrict filesystem access to the state directory and its backups
  ([writer fence](docs/reference/store.md#writer-fence)).
- The state directory, `.coordination-kit/`, stays out of Git: the store refuses to write unless
  Git ignores it. Keep store backups outside the checkout
  ([state](docs/reference/configuration.md#state)).
- Message bodies, and work reasons and references, that match a common secret shape are refused
  ([secret shapes](docs/reference/store.md#message-lifecycle)). The check is a safeguard; do not
  put credentials in messages.

<a id="usage"></a>

## Documentation

| Section                               | Covers                                                                         |
| ------------------------------------- | ------------------------------------------------------------------------------ |
| [Guides](docs/guides/README.md)       | Getting started, the work-item workflow, operations, AI review and development |
| [Reference](docs/reference/README.md) | Commands, configuration, the store, messages, the registry and work files      |
| [Design](docs/design/README.md)       | The architecture and the rules and rationale of each area                      |

The [documentation map](docs/README.md) adds a reading order and the work records.

<a id="developing"></a>
<a id="source-layout"></a>
<a id="compatibility-and-releases"></a>

## Contribute

The [development guide](docs/guides/development.md) covers local checks, the source layout and
releases.

## Licence

[MIT](LICENSE).
