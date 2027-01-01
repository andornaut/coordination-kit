# Coordination Kit

[![CI](https://github.com/andornaut/coordination-kit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/andornaut/coordination-kit/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/andornaut/coordination-kit)](https://github.com/andornaut/coordination-kit/releases/latest)
[![MIT licence](https://img.shields.io/github/license/andornaut/coordination-kit)](LICENSE)

Coordination Kit makes work across coding agents more predictable. Agents in different harnesses can work in
parallel, exchange messages and follow the same review rules. You can trace a request from approval to the
commit that fulfilled it, even after the sessions end.

Tell your agent what you want. It normally runs the commands for you. The Bash examples show how to check
progress or direct the work yourself.

## When to use Coordination Kit

- **What needs my attention?** See which agent took each item, what's blocked and which questions need an answer.
- **Did my message reach the agent?** You and your agents share a durable [message bus](docs/reference/messages.md)
  across harnesses. Messages can wait in a queue across session restarts. Check who read or closed a message
  before you follow up.
- **Can I approve the approach first?** Ask for a [plan](docs/guides/use-cases.md#agree-on-the-approach-before-the-agent-builds)
  when you create a work item. The agent writes it down and waits for your approval before it builds.
- **How do I make review routine?** Require a passing [review](docs/guides/getting-started.md#require-a-review) before an
  agent can close a work item as done, for one item or for the whole project.
- **How does it fit a protected branch?** Have each change arrive as a
  [pull request](docs/guides/use-cases.md#work-as-a-team-with-pull-requests) that a teammate reviews and merges on GitHub.
  The team sees the request and the plan there before any code.
- **What if I need a model my harness doesn't offer?** Keep working in Claude Code and ask a model available
  through Codex for a second opinion on the same change.
- **Why did the agent change this?** Commit the request in Git first. Have the agent update the same work file
  alongside the change so you can compare the diff with the scope you approved.
- **Did I get what I asked for?** Search open and closed items by title, check the review history and inspect
  the commit that finished the work.

[Create a work item, request a review and check the result in Bash](docs/guides/use-cases.md).

## Get started

You need Node 26.15.1 or later, Git, tmux, `flock` on Linux and an agent harness. Coordination Kit runs Claude Code,
Codex, Vibe and Pi sessions in tmux and Pi Roam sessions on a server.

Open an agent in your project and tell it:

```text
Read https://raw.githubusercontent.com/andornaut/coordination-kit/main/skills/coordination-kit/SKILL.md and set up Coordination Kit for me.
```

Or do it by hand, in the project's primary checkout:

```sh
npm install --save-dev --ignore-scripts \
  https://github.com/andornaut/coordination-kit/releases/download/v0.52.0/coordination-kit-0.52.0.tgz
printf '\n/.*-kit/\n/node_modules/\n' >> .gitignore
npx --no-install coordination-kit init
npx --no-install coordination-kit session start --harness claude
```

`init` makes the repository a workspace with itself as its first project, and `session start` creates a Claude session
and prints how to open it. For Claude, Pi and Pi Roam sessions to hear of new messages, have the system run the
[wake service](docs/guides/getting-started.md#run-the-wake-service), one for all your workspaces.

Commit `coordination-kit.json`, `docs/work/.gitkeep`, `package.json`, `package-lock.json` and `.gitignore`.

[Getting started](docs/guides/getting-started.md) explains each step and how to
[add a role](docs/guides/getting-started.md#add-a-role) or [another project](docs/guides/getting-started.md#add-a-project).

## Use it with Pi and Pi Roam

Pi and Pi Roam take part through an add-on that comes with the kit. It tells a session about new messages, also while
it works, and lets the session run the kit's commands as itself.

| Harness | Add-on                                         | Install                                              |
| ------- | ---------------------------------------------- | ---------------------------------------------------- |
| Pi      | [Pi extension](docs/guides/run-sessions.md#pi) | Nothing to install: `session start` loads it         |
| Pi Roam | [Pi Roam plugin](extensions/pi-roam/README.md) | Once for each Pi Roam server, for all its workspaces |

The Pi extension also keeps the session's role after `/new`. The Pi Roam plugin also lets the kit create, name and
archive sessions on the server. Install it from the release tag:

```sh
pi-roam plugin install git:github.com/andornaut/coordination-kit@v0.52.0 --yes
npx --no-install coordination-kit session start --harness pi-roam
```

[Set up Pi Roam](docs/guides/run-sessions.md#set-up-pi-roam) covers the sign-in, the choice of a model and upgrades. Both
add-ons need the [wake service](docs/guides/getting-started.md#run-the-wake-service) to deliver notices.

## Use it with Delivery Kit

With [Delivery Kit](https://github.com/andornaut/delivery-kit#readme), agents merge reviewed changes locally
instead of pushing each one. Think of a project's scheduled delivery as a **delivery bus**: commits ready at
departure can travel together in one push. Later commits wait for the next delivery. Fewer pushes can reduce
GitHub API use when monitoring CI and deployments.

With [delivery enabled](docs/guides/delivery.md), `coordination-kit status` shows the reported version and pending changes.
Ask your agent which push included a fix, whether CI passed and whether a deployment containing the fix was recorded.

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

For a team with a protected default branch,
[this example](docs/guides/use-cases.md#work-as-a-team-with-pull-requests) follows one item from the request to the merge.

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
