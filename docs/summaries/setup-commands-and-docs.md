---
title: Setup, commands and docs
read-when: You change `init`, the setup skill, options, output, exit codes, the docs or the tests
updated: 2026-12-26
---

## Current state

A new user tells an agent to follow the skill `coordination-kit-setup`, which asks a few questions and runs
`init`, `project add`, `role add` and `session start`. The same steps by hand are in
[getting started](../guides/getting-started.md). The commands share one grammar, and those that report results one
report form, which [commands](../reference/commands.md) defines.

## Decisions

### Setup

- The docs name the skill first, then guided examples, then the command reference. Daily use needs no
  skill (wk-0036).
- `init` makes a repository a workspace with itself as its first project. `project add` and `role add` add to it, and a
  separate folder for the workspace is an option (ck-0287). Repeating them is safe. They answer no trust prompt
  (wk-0021), start no session and commit nothing ([init](../reference/commands.md#init)).
- A project without named roles has one, and a project with several names at least two (wk-0036).
- `init` leaves Delivery Kit to the user (wk-0032).
- `init` of a newer release upgrades the kit where `package.json` names it, so that an upgrade is the same command as
  the setup. It never downgrades, and runs while sessions do, but not while a managed runner does
  ([upgrade](../reference/commands.md#upgrade)).
- Projects with a common prefix get distinct, readable
  short names (wk-0022).
- `init` refuses a linked worktree as the root. Other commands take it as its primary checkout (wk-0030).

### Commands

- Addresses, `--session NAME` and `--harness HARNESS` select sessions. `session stop`, `session restart`, `session regroup` and
  `session instruct` need a selection or `--all` (wk-0030).
- `check` takes projects, and without one also checks what sessions need and Delivery Kit
  ([check](../reference/commands.md#check)).
- A command is a noun and a verb, except `init`, `check`, `status` and `help` ([usage](../reference/commands.md#usage)).
- `session start` prints how to open each tmux session with a selected live session, from a terminal and from
  inside tmux. It names no address of a Pi Roam page, because `pi-roam start` prints a sign-in link
  ([session start](../reference/commands.md#session-start)).
- One `mode` holds for Claude, Codex and Vibe, so that a workspace has one permission setting
  ([permission mode](../reference/configuration.md#permission-mode)).
- Coordination Kit and Delivery Kit share the rules for refusals, problem lines, usage errors, exit codes, the help and
  `--version --format json` (wk-0030).
- Reports are text by default, and JSON with `--format json` (wk-0028). `session observe` prints JSON, because a
  tmux hook runs it ([output](../reference/commands.md#output-and-exit-status)).
- `status` ends with the next commands only when one applies, so that a user need not look them up
  ([status](../reference/commands.md#status)).
- `status` also reports the work of each project, and `instructions show status` tells how an agent tells the user about it. It replaces a skill,
  because no kit needs an installed skill (wk-0039)
  ([instructions for agents](../design/coordination.md#output-for-agents)).
- `instructions show NAME` prints how an agent works or uses a result, and a command that people also run only names it, so
  that they do not read text for agents (wk-0040)
  ([instructions for agents](../design/coordination.md#output-for-agents)).
- `status` exits 1 only when it could not read a source. Problems that it lists do not count (wk-0030).

### Docs and tests

- The README has the setup, and the guides and reference pages have the operations and the details. Both
  kits share this layout (wk-0002).
- Delivery Kit documents its runner, and the docs here link to it (wk-0002).
- The docs describe the setup of one project first, then more projects, and Delivery Kit as an addition (ck-0287).
- No live test uses the user's running Pi Roam server (wk-0022).
