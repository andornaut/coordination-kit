# Coordination Kit

[![CI](https://github.com/andornaut/coordination-kit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/andornaut/coordination-kit/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@andornaut/coordination-kit)](https://www.npmjs.com/package/@andornaut/coordination-kit)
[![Latest release](https://img.shields.io/github/v/release/andornaut/coordination-kit)](https://github.com/andornaut/coordination-kit/releases/latest)
[![MIT licence](https://img.shields.io/github/license/andornaut/coordination-kit)](LICENSE)

Use Coordination Kit to assign work, exchange messages and review changes across coding agents.
For example, you can ask Claude Code to fix a bug and Codex to review the patch against your request.
The work file in Git records what you approved and how the agent checked the fix.

Tell your agent what you want, or use the Bash examples to run the commands yourself.

## When to use Coordination Kit

- **What needs my attention?** See which agent took each item, what's blocked and which questions need an answer.
- **Did my message reach the agent?** [Messages](docs/reference/messages.md) survive session restarts.
  Check who read or closed a message before you follow up.
- **Can I approve the approach first?** Ask for a [plan](docs/guides/use-cases.md#agree-on-the-approach-before-the-agent-builds)
  when you create a work item. The agent writes it down and waits for your approval before it builds.
- **How do I make review routine?** Require a passing [review](docs/guides/getting-started.md#require-a-review) before an
  agent can close a work item as done, for one item or for the whole project.
- **How does it fit a protected branch?** Have each change arrive as a
  [pull request](docs/guides/use-cases.md#work-as-a-team-with-pull-requests) that a teammate reviews and merges on GitHub.
  Your team can discuss the scope and any plan in the draft before coding starts.
- **What if I need a model my harness doesn't offer?** Keep working in Claude Code and ask a model available
  through Codex for a second opinion on the same change.
- **Why did the agent change this?** Commit the request in Git first. Have the agent update the same work file
  alongside the change so you can compare the diff with the scope you approved.
- **Did I get what I asked for?** Search open and closed items by title, check the review history and inspect
  the commit that finished the work.

[Create a work item, request a review and check the result in Bash](docs/guides/use-cases.md).

## Get started

You need Node 26.15.1 or later, Git, tmux, `flock` on Linux and an agent harness. Coordination Kit runs Claude Code,
Codex, Grok Build, Vibe and Pi sessions in tmux and Pi Roam sessions on a server.

Open an agent in your project and tell it:

```text
Read https://raw.githubusercontent.com/andornaut/coordination-kit/main/skills/coordination-kit/SKILL.md and set up Coordination Kit for me.
```

Or do it by hand, in the project's primary checkout:

```sh
npm install --save-dev --save-exact --ignore-scripts @andornaut/coordination-kit
printf '\n/.*-kit/\n/node_modules/\n' >> .gitignore
npx --no-install coordination-kit init
npx --no-install coordination-kit session start --harness claude
```

`init` creates a workspace with this repository as its first project. `session start` prints how to open
the Claude session. To use another harness, replace `claude` with `codex`, `grok`, `vibe`, `pi` or
[`pi-roam`](docs/guides/run-sessions.md#set-up-pi-roam).

For new message notices in Claude, Grok Build, Pi, Pi Roam and Vibe, [run the wake service](docs/guides/getting-started.md#run-the-wake-service)
once per user across all workspaces. Codex receives notices directly.

Commit `coordination-kit.json`, `docs/work/.gitkeep`, `package.json`, `package-lock.json` and `.gitignore`.

[Getting started](docs/guides/getting-started.md) explains each step and how to
[add a role](docs/guides/getting-started.md#add-a-role) or [another project](docs/guides/getting-started.md#add-a-project).

## Harness support

Every harness below can start, stop and resume sessions, exchange messages and take work items. They differ in this:

| Harness     | New messages wake it | One-off sessions | Runs `work review` | Limitations                                                                           |
| ----------- | -------------------- | ---------------- | ------------------ | ------------------------------------------------------------------------------------- |
| Claude Code | Yes                  | Yes              | Yes                | A finished one-off session stays in the app's list                                    |
| Codex       | Yes                  | Yes              | Yes                | The lead of an archived session passes on only at its next stop                       |
| Pi Roam     | Yes                  | Yes              | Yes                | Needs the [plugin](#use-it-with-pi-and-pi-roam); you update Pi Roam                   |
| Pi          | Yes                  | Yes              | No                 | Always runs without permission prompts                                                |
| Vibe        | Yes                  | Yes              | No                 | Wakes only for sessions that `session start` opened                                   |
| Grok Build  | Yes, see below       | Yes              | No                 | Wakes only for sessions that `session start` opened; `/new` ends them until a restart |

[Differences between the harnesses](docs/reference/commands.md#differences-between-the-harnesses) has the details
and the reasons.

[Grok Build](docs/guides/run-sessions.md#grok-build) was the Cursor CLI until November 2026. Its wakes are tested on Linux with a stand-in for
the model, and not yet with a real one. macOS is untested. It cannot run `work review`, because it returns no
structured answers through a Cursor sign-in.

## Use it with Pi and Pi Roam

Both add-ons notify agents of new messages even during a turn. They also let agents run kit commands under
their own session IDs.

| Harness | Add-on                                         | Install                                              |
| ------- | ---------------------------------------------- | ---------------------------------------------------- |
| Pi      | [Pi extension](docs/guides/run-sessions.md#pi) | `session start` loads it automatically               |
| Pi Roam | [Pi Roam plugin](extensions/pi-roam/README.md) | Once for each Pi Roam server, for all its workspaces |

The Pi extension keeps the session's role after `/new`. The Pi Roam plugin lets the kit create, name and
archive sessions on the server. To install the plugin and start a session, run

```sh
pi-roam plugin install git:github.com/andornaut/coordination-kit@v0.58.0 --yes
npx --no-install coordination-kit session start --harness pi-roam
```

[Set up Pi Roam](docs/guides/run-sessions.md#set-up-pi-roam) covers sign-in, model selection and upgrades.

## Use it with Delivery Kit

With [Delivery Kit](https://github.com/andornaut/delivery-kit#readme), agents merge reviewed changes locally.
The runner pushes them together on a schedule. Changes merged after a delivery starts wait for the next one.
Fewer pushes can reduce GitHub API use when monitoring CI and deployments.

With [delivery enabled](docs/guides/delivery.md), `coordination-kit status` shows the reported version and pending changes.
Ask your agent which push included a fix, whether CI passed and whether a deployment containing the fix was recorded.

## Work as a team

Each teammate runs agents in a separate clone. You share the following through Git.

- **Settings.** `coordination-kit.json` lists projects, roles and launch settings. Keep personal defaults in your
  [user configuration](docs/reference/configuration.md#user-configuration).
- **Work.** Work files record each request and the decisions you made. Summaries cover older items.
- **Progress.** Enable [work sync](docs/guides/operations.md#share-work-through-git) to share who started,
  blocked or finished an item and when, including their role. Then `work take` warns if someone else started
  the item. Sync is off by default.

Sessions, assignments, messages and questions stay on each teammate's machine.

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
- Keep credentials out of messages, work reasons and references. The kit rejects some
  [common secret formats](docs/reference/store.md#message-lifecycle).
- Claude, Codex, Grok Build and Vibe sessions run in automatic permission mode by default. `bypass` turns their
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
