# Workspace Kit

[![CI](https://github.com/andornaut/workspace-kit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/andornaut/workspace-kit/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/andornaut/workspace-kit)](https://github.com/andornaut/workspace-kit/releases/latest)
[![MIT licence](https://img.shields.io/github/license/andornaut/workspace-kit)](LICENSE)

Workspace Kit runs crews of agent sessions of a Coordination Kit workspace in tmux, sends each its startup instructions and can start and stop the workspace's Delivery Kit runner.

## Stack

| Layer | Project                                                           | Builds on                                     | Provides                                                                  |
| ----- | ----------------------------------------------------------------- | --------------------------------------------- | ------------------------------------------------------------------------- |
| 4     | [Games Workspace](https://github.com/andornaut/games-workspace)   | Workspace Kit, Delivery Kit, Coordination Kit | The games workspace: crews, shared policies and operations                |
| **3** | **[Workspace Kit](https://github.com/andornaut/workspace-kit)**   | **Delivery Kit, Coordination Kit**            | **Agent sessions in tmux, startup instructions and the runner lifecycle** |
| 2     | [Delivery Kit](https://github.com/andornaut/delivery-kit)         | Coordination Kit                              | Scheduled, gated delivery of each app                                     |
| 1     | [Coordination Kit](https://github.com/andornaut/coordination-kit) | None                                          | Crews, registry, messages, wakes and work records                         |

## Get started

In the Git repository that is to be the workspace root, run this with the checkout of each project:

```sh
npx --yes --legacy-peer-deps \
  https://github.com/andornaut/workspace-kit/releases/download/v10.0.0/workspace-kit-10.0.0.tgz \
  init --app PATH
```

It installs the three kits, writes their configuration, checks it and prints one command that starts the sessions for each harness on `PATH`. `--app` can be given more than once, and running it again adds a project. For a workspace of one project, run it there with `--app .`.

[Getting started](docs/guides/getting-started.md) lists the prerequisites and the full setup.

To have an agent do the setup, give it this README or install the [agent-kits skill](https://github.com/andornaut/dotfiles/blob/main/root/%24HOME/.agents/skills/agent-kits/SKILL.md), which chooses the kit.

## Documentation

| Section                               | Covers                                                                                    |
| ------------------------------------- | ----------------------------------------------------------------------------------------- |
| [Guides](docs/guides/README.md)       | Setup, day-to-day operation and development                                               |
| [Reference](docs/reference/README.md) | Command syntax and reports, and `workspace-kit.json` keys                                 |
| [Design](docs/design/README.md)       | Ownership across the kits, sessions, startup instructions, wakes and the runner lifecycle |

The [documentation map](docs/README.md) links every page.

## Contribute

See the [development guide](docs/guides/development.md) for the container checks, CI and the release procedure.

## Licence

[MIT](LICENSE).
