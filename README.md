# Coordination Kit

[![CI](https://github.com/andornaut/coordination-kit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/andornaut/coordination-kit/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/andornaut/coordination-kit)](https://github.com/andornaut/coordination-kit/releases/latest)
[![MIT licence](https://img.shields.io/github/license/andornaut/coordination-kit)](LICENSE)

Coordination Kit is a CLI for projects that coding agents work on. It runs Claude Code, Codex, Vibe and Pi
sessions in tmux and Pi Roam sessions on a server, lets them send each other messages, and records the questions,
decisions and work of the project in Git and a local store. It works for one project, and for several that are
run together.

## Get started

You need Node 26.15.1 or later, Git, tmux, on Linux `flock`, and an agent harness. Open an agent in your project and
tell it:

```text
Read https://raw.githubusercontent.com/andornaut/coordination-kit/main/skills/coordination-kit-setup/SKILL.md and set up Coordination Kit for me.
```

Or do it by hand, in the project's primary checkout:

```sh
npm install --save-dev --ignore-scripts \
  https://github.com/andornaut/coordination-kit/releases/download/v0.46.0/coordination-kit-0.46.0.tgz
printf '\n/.*-kit/\n/node_modules/\n' >> .gitignore
npx --no-install coordination-kit init
npx --no-install coordination-kit session start --harness claude
```

`init` makes the repository a workspace with itself as its first project, and `session start` creates a Claude session
and prints how to open it. For Claude, Pi and Pi Roam sessions to hear of new messages, have the system run the
[wake service](docs/guides/getting-started.md#run-the-wake-service), one for all your workspaces.

Commit `coordination-kit.json`, `docs/work/.gitkeep`, `package.json`, `package-lock.json` and `.gitignore`.

Give the project roles, each with its own session and messages, or add another project:

```sh
npx --no-install coordination-kit role add my-project/review
npx --no-install coordination-kit project add ../other-project
npx --no-install coordination-kit session start --harness claude
```

Then the agents, or you, can write to each other and see what is going on:

```sh
npx --no-install coordination-kit msg send --to my-project/review --body "Please review the last commit."
npx --no-install coordination-kit status
```

[Getting started](docs/guides/getting-started.md) explains each step.

[Delivery Kit](https://github.com/andornaut/delivery-kit) is an optional add-on for scheduled, checked
[delivery](docs/guides/delivery.md).

## Work as a team

Coordination Kit is for one person and for teams. Each member runs their own agent sessions in their own clone, and
Git carries what the team shares:

- **Settings:** `coordination-kit.json`, with the projects, roles and launch settings. A member's own defaults stay in
  their [user configuration](docs/reference/configuration.md#user-configuration).
- **Work:** the work files, with the scope and decisions of each item, and the summaries of old work.
- **Progress:** which role and person started, blocked or finished an item and when, once the project turns on
  [work sync](docs/guides/operations.md#share-work-through-git). It is off by default. `work take` then warns when someone
  else already started the item.

Sessions, messages, questions and which session has an item stay on each member's machine.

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
- Claude, Codex and Vibe sessions run in automatic permission mode by default. `bypass` turns their
  prompts off. Pi and Pi Roam always run in `bypass` and have no permission prompts
  ([permission mode](docs/reference/configuration.md#permission-mode)).

## Documentation

| Section                               | Covers                                                                       |
| ------------------------------------- | ---------------------------------------------------------------------------- |
| [Guides](docs/guides/README.md)       | Setup, running sessions, operations, delivery and development                |
| [Reference](docs/reference/README.md) | Commands, configuration, the store, messages, the registry and work files    |
| [Design](docs/design/README.md)       | The [model](docs/design/architecture.md#model), the layers and their reasons |

The [summaries](https://github.com/andornaut/coordination-kit/blob/main/docs/summaries/README.md)
state by topic what was decided, why, and the known gaps.

## Contribute

Set up a checkout with `npm ci --ignore-scripts && npm run prepare`. The
[development guide](docs/guides/development.md) covers the checks, CI, the source layout and
releases.

## Licence

[MIT](LICENSE).
