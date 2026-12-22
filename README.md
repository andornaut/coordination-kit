# Workspace Kit

Workspace Kit runs crews of agent sessions of a Coordination Kit workspace in tmux, sends each its startup instructions and can start and stop the workspace's Delivery Kit runner.

## Stack

| Layer | Project                                                           | Builds on                                     | Provides                                                                  |
| ----- | ----------------------------------------------------------------- | --------------------------------------------- | ------------------------------------------------------------------------- |
| 4     | [Games Workspace](https://github.com/andornaut/games-workspace)   | Workspace Kit, Delivery Kit, Coordination Kit | The games workspace: crews, shared policies and operations                |
| **3** | **[Workspace Kit](https://github.com/andornaut/workspace-kit)**   | **Delivery Kit, Coordination Kit**            | **Agent sessions in tmux, startup instructions and the runner lifecycle** |
| 2     | [Delivery Kit](https://github.com/andornaut/delivery-kit)         | Coordination Kit                              | Scheduled, gated delivery of each app                                     |
| 1     | [Coordination Kit](https://github.com/andornaut/coordination-kit) | None                                          | Crews, registry, messages, wakes and work records                         |

## Get started

Install Coordination Kit, Delivery Kit and Workspace Kit at the workspace root, create `workspace-kit.json`, then check it and start a session in each crew:

```sh
npx --no-install workspace-kit check --root .
npx --no-install workspace-kit start --harness claude --root .
```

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
