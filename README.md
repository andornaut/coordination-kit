# Coordination Kit

[![CI](https://github.com/andornaut/coordination-kit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/andornaut/coordination-kit/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/andornaut/coordination-kit)](https://github.com/andornaut/coordination-kit/releases/latest)
[![MIT licence](https://img.shields.io/github/license/andornaut/coordination-kit)](LICENSE)

Coordination Kit tracks work and keeps messages and decisions available across agent sessions.
Use it in a standalone Git repository or in a shared workspace where a coordinator serves
multiple repositories.

Start with Coordination Kit alone. Add a companion only for the workflow you need.

| Workflow                                             | Tools                                                                                                           |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Track work in one Git repository                     | Coordination Kit. Run `coordination-kit init` and use `task`.                                                   |
| Collaborate across sessions without managed delivery | Coordination Kit. Register roles and use the durable inbox. This works in one repository or a shared workspace. |
| Start and inspect registered workspace sessions      | Coordination Kit and [Workspace Kit](https://github.com/andornaut/workspace-kit). Delivery Kit is optional.     |
| Run gates and coordinate delivery                    | Add [Delivery Kit](https://github.com/andornaut/delivery-kit).                                                  |

- **Git** holds project configuration, tracked work files and the commits people review.
  Use `task` to track a standalone change through landing and `work` to track an assigned
  work file in a shared workspace.
- **The coordination store** records messages, approvals, holds and work transitions outside
  version control. Back it up separately from Git.
- **The registry** binds roles to their Codex or Claude conversations and worktrees. A wake
  prompts a recipient to check the inbox. The recipient records handling separately from inbox delivery.

## Get started

<a id="install-and-pin"></a>
<a id="start-an-assigned-task"></a>
<a id="find-work-by-description"></a>
<a id="clean-up-agent-owned-resources"></a>

Use the [standalone quickstart](docs/guides/getting-started.md#set-up-a-standalone-project) to
initialize one repository, follow the [task and team walkthrough](docs/guides/standalone.md), or
[join a shared workspace](docs/guides/getting-started.md#join-an-existing-workspace).
The [CLI helper](docs/guides/getting-started.md#define-the-cli-helper) keeps the installed
version and primary checkout explicit from any worktree.

<a id="usage"></a>

## Documentation

- [Guides](docs/guides/README.md) cover everyday workflows, workspace setup and upgrades.
- [CLI reference](docs/reference/commands.md) covers command forms, root selection and task discovery.
- [Coordination store](docs/reference/store.md#everyday-operations) covers messages, approvals and holds.
- [Documentation index](docs/README.md) maps the guides, reference and design.

<a id="developing"></a>
<a id="source-layout"></a>
<a id="compatibility-and-releases"></a>

## Contribute

Start with the [development guide](docs/guides/development.md#developing) for local checks.
See the [source layout](docs/guides/development.md#source-layout) to find the code that owns a change.

## Licence

[MIT](LICENSE).
