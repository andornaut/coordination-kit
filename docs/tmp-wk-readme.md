# Workspace Kit

[![CI](https://github.com/andornaut/workspace-kit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/andornaut/workspace-kit/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/andornaut/workspace-kit)](https://github.com/andornaut/workspace-kit/releases/latest)
[![MIT licence](https://img.shields.io/github/license/andornaut/workspace-kit)](LICENSE)

Workspace Kit runs crews of agent sessions of a Coordination Kit workspace in tmux and sends each its startup instructions. With the optional Delivery Kit, it can also start and stop the workspace's delivery runner.

## Choose the kits

| You want                                                         | Install                                                                              |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| One project whose agents track work, messages and decisions      | [Coordination Kit](https://github.com/andornaut/coordination-kit)                    |
| Several projects run together, with their agent sessions in tmux | Coordination Kit and **[Workspace Kit](https://github.com/andornaut/workspace-kit)** |
| Scheduled, checked delivery as well                              | add [Delivery Kit](https://github.com/andornaut/delivery-kit) to either              |

## Get started

Tell your agent, such as Claude Code, Codex, Vibe or Pi:

```text
Read https://raw.githubusercontent.com/andornaut/workspace-kit/main/skills/workspace-kit-setup/SKILL.md and set up a workspace for me.
```

It looks at your projects, asks a few questions, sets everything up and starts the sessions. It works for existing and new projects, and later adds a project, a role or a harness.

To do it yourself, run this in the Git repository that is to be the workspace root, with the checkout of each project:

```sh
npx --yes --legacy-peer-deps \
  https://github.com/andornaut/workspace-kit/releases/download/v12.2.0/workspace-kit-12.2.0.tgz \
  init --app PATH
```

It installs Coordination Kit and Workspace Kit, writes their configuration, checks it and prints one command that starts the sessions for each harness on `PATH`. `--app` can be given more than once, and running it again adds a project. The command of a newer release also [upgrades the kits](docs/guides/getting-started.md#upgrade). For a workspace of one project, run it there with `--app .`.

[Getting started](docs/guides/getting-started.md) has the prerequisites, [examples](docs/guides/getting-started.md#examples) and how to [add delivery](docs/guides/getting-started.md#add-delivery). [Commands](docs/reference/commands.md) lists every command.

## Documentation

| Section                               | Covers                                                                                    |
| ------------------------------------- | ----------------------------------------------------------------------------------------- |
| [Guides](docs/guides/README.md)       | Setup, day-to-day operation and development                                               |
| [Reference](docs/reference/README.md) | Command syntax and reports, and `workspace-kit.json` keys                                 |
| [Design](docs/design/README.md)       | Ownership across the kits, sessions, startup instructions, wakes and the runner lifecycle |

The [documentation map](docs/README.md) links every page. The [summaries](https://github.com/andornaut/workspace-kit/blob/main/docs/summaries/README.md) hold the decisions, their reasons and the known gaps by topic.

## Contribute

See the [development guide](docs/guides/development.md) for the container checks, CI and the release procedure.

## Licence

[MIT](LICENSE).
