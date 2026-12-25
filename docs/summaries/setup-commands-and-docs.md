---
title: Setup, commands and docs
read-when: You change `init`, the setup skill, options, output, exit codes, the docs or the tests
updated: 2026-12-25
---

## Current state

A new user tells an agent to follow the skill `workspace-kit-setup`, which asks a few questions and runs
`init` and `start`. The same steps by hand are in [getting started](../guides/getting-started.md). The
commands share one grammar, and those that report results one report form, which
[commands](../reference/commands.md) defines.

## Decisions

### Setup

- The docs name the skill first, then guided examples, then the command reference. Daily use needs no
  skill (wk-0036).
- `init` sets up a root with one command, and adding an app is the same command with another `--app`.
  Repeating it is safe. It answers no trust prompt (wk-0021), starts no session and commits nothing
  ([init](../reference/commands.md#init)).
- `init` with `--crew` registers a new app with its crews (wk-0036), at least two, and gives an existing
  app those that it lacks ([init](../reference/commands.md#init)).
- `init` installs Coordination Kit and Workspace Kit, and leaves Delivery Kit to the user (wk-0032).
- `init` prints the `start` command also when a missing Git remote is the only problem. Apps with a
  common prefix get distinct, readable short names (wk-0022).
- `init` refuses a linked worktree as the root. Other commands take it as its primary checkout (wk-0030).

### Commands

- Addresses, `--session NAME` and `--harness HARNESS` select sessions. `stop`, `restart`, `regroup` and
  `instruct` need a selection or `--all` (wk-0030).
- `check` takes no selection, because it checks the configuration of the whole workspace
  ([check](../reference/commands.md#check)).
- Every command is one word ([usage](../reference/commands.md#usage)).
- `start` prints how to open each tmux session with a selected live session, from a terminal and from
  inside tmux. It names no address of a Pi Roam page, because `pi-roam start` prints a sign-in link
  ([start](../reference/commands.md#start)).
- One `mode` holds for Claude, Codex and Vibe, so that a workspace has one permission setting
  ([launch modes](../reference/configuration.md#launch-modes)).
- The three kits share the rules for refusals, problem lines, usage errors, exit codes, the help and
  `--version --format json` (wk-0030).
- Reports are text by default, and JSON with `--format json` (wk-0028). `rebind` prints JSON, because a
  tmux hook runs it ([output](../reference/commands.md#output-and-exit-status)).
- `status` exits 1 only when it could not read a source. Problems that it lists do not count (wk-0030).

### Docs and tests

- The README has the setup, and the guides and reference pages have the operations and the details. The
  three kits share this layout (wk-0002).
- Coordination Kit documents the registry and the work records, and Delivery Kit its runner. The docs
  here link to them (wk-0002).
- The docs describe the setup with two kits first, and Delivery Kit as an addition (wk-0032).
- No live test uses the user's running Pi Roam server (wk-0022).

## Limits

- `init` upgrades no kit: it keeps the versions that `package.json` names. An upgrade is an `npm install`
  in the root ([change the package set](../guides/operations.md#change-the-package-set)).
