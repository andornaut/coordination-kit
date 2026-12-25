# Configuration

The root's committed `coordination-kit.json` and where the kit keeps mutable state.

Configuration never holds secret values. Use the operator's existing authentication and credential
references.

## The configuration file

`coordination-kit.json` sits at the [root](commands.md#root): the primary checkout of a project, or
a workspace checkout that coordinates several apps. A project and a workspace use the same file,
schema 3.

```json
{
  "schema": 3,
  "apps": {
    "dashboard": {
      "name": "Dashboard",
      "short": "dash",
      "path": "../dashboard",
      "crews": ["planner", "builder"],
      "defaultCrew": "planner"
    },
    "workspace": { "path": ".", "short": "work" }
  }
}
```

| Key                | Required | Value                                                                                                     |
| ------------------ | -------- | --------------------------------------------------------------------------------------------------------- |
| `schema`           | Yes      | `3`.                                                                                                      |
| `apps`             | Yes      | At least one app; see [apps and crews](#apps-and-crews).                                                  |
| `instructionsRoot` | No       | The directory holding app and crew instructions, default `docs/crews`; see [instructions](#instructions). |
| `review`           | No       | The AI review stage for work items; see [review](#review).                                                |

Unknown keys, and keys whose names look like secrets, are refused. Each problem is reported with
its JSON pointer.

### Remote and default branch

Each app's checkout has one Git remote, or none for a project that stays local. The remote publishes the default branch, names the
[forge](#ci) project and carries the [work journal](work-files.md#journal-branch).
The default branch, the branch work items land on, is the one `refs/remotes/<remote>/HEAD` names.

| Checkout                      | Default branch | [check](commands.md#check) problem                             |
| ----------------------------- | -------------- | -------------------------------------------------------------- |
| One remote with a HEAD ref    | Its target     | None                                                           |
| One remote without a HEAD ref | `main`         | `branch-unresolved`: run `git remote set-head <remote> --auto` |
| No remote                     | `main`         | `remote-missing`, a warning                                    |
| Several remotes               | `main`         | `remote-ambiguous`, naming the remotes without their URLs      |

A clone of a non-empty remote has its HEAD ref; a clone of an empty remote, or a checkout whose
remote was added later, needs `set-head`.
`status`, `work`, AI review and [crew list](commands.md#crew-list) use the same branch.
[work sync](commands.md#work-sync) refuses a checkout without a remote with `remote-missing` and
one with several with `remote-ambiguous`. [work close](commands.md#work-close) skips the push
check in both cases; for a `done` item it then has no CI to wait for without a remote, and refuses
several remotes with `remote-ambiguous`.

## Apps and crews

An app is a unit of identity with its own work files: a product, a kit, or the workspace itself.
Its key in `apps` is the app ID.

- `path` (required): the app's directory relative to the root, inside some Git checkout. Several
  apps may share a checkout. A project is one app at `"."`. A path that normalizes to the root,
  such as `./`, is the app at `.` everywhere: for owners outside every app in `status` and for
  [wake failure reports](#wake-failure-reports).
- `name`: display name of at most 32 letters, digits, spaces, `.`, `_` and `-`, starting with a
  letter or digit. Defaults to the app ID, of any length. `crew list` reports it.
- `short`: a short name for the app. It is a slug of
  at most eight characters. Defaults to the app ID, of any length. Two apps may not share one, and an app's `short` may not
  be another app's ID (`config-invalid`). It starts the
  session names of an app with several crews, such as `dash-builder`; it is not an address.
- `crews`: two or more crew names. Omit it for a single-crew app.
- `defaultCrew`: one of `crews`, required with `crews`, so adding a crew means choosing one. It is
  the crew `msg send --to APP` and `crew join APP` use, and the crew
  [work new](commands.md#work-new) names without `--crew`. A single-crew app takes no `defaultCrew`: its one crew is the default.
- `instructionsRoot`: the directory holding this app's [instructions](#instructions), relative to
  the root. It overrides the top-level `instructionsRoot` for this app.
- `summaries`: the size limits of the app's [topic summaries](work-files.md#summaries), in units of
  1024 bytes: `maxFileKB` for one summary, default 10, and `maxTotalKB` for all of them without the
  index, default 100. Both are positive integers, and `maxFileKB` may not exceed `maxTotalKB`. Raise
  them for a large project: `"summaries": { "maxFileKB": 15, "maxTotalKB": 200 }`.
- `workSync`: `true` lets [work sync](commands.md#work-sync) share the app's work on its
  [journal branch](work-files.md#journal-branch); default `false`, which refuses `work sync` with
  `work-sync-disabled`. A value other than a boolean is refused.

A single-crew app has one crew whose key is the app ID, such as `workspace`. An app with crews has
one crew key per crew, `APP/CREW`, such as `dashboard/builder`. These keys are the keys of the
[registry](registry.md); an [address](commands.md#addresses) `APP` targets every crew of the app.

Add a crew with [crew add](commands.md#crew-add), which moves the app's sessions, history and work
files to the new crew keys. No command turns an app with crews back into a single-crew app. After
removing `crews` by hand, with the app's sessions stopped, change the `crew` of its sessions in
`.coordination-kit/registry.json` from `APP/CREW` to `APP`. Until then every command that reads the
registry refuses with `registry-crew-unconfigured`, its `reason` naming the stale key.

App IDs and crew names are slugs: lowercase letters, digits, dashes and underscores, starting
with a letter or digit, at most 64 characters (`^[a-z0-9][a-z0-9_-]{0,63}$`). A slash, whitespace,
an uppercase letter or a leading dash or underscore is refused with an error naming the value.

The crews `coordination-kit/operator` and `coordination-kit/watchdog` are reserved: no app may
declare, bind or send as them. A plain shell writes as the
[operator](commands.md#identity), and the watchdog sends the store's own reports. An app with the
ID `coordination-kit` keeps its default crew, addressed as `coordination-kit`.

### Crew directories

Every crew works in its app's directory, the app's `path` resolved against the root, in the app's
primary checkout on its [default branch](#remote-and-default-branch). Crews of one app share it. A crew edits
there only to integrate, fast-forward only, and for bookkeeping. Every other change is made in a
worker worktree at `<app checkout>/.worktrees/<work-id>`, on a branch `<work-id>` from the
default branch. A crew has
no worktree or branch of its own.

For example:

- `dashboard/builder` and `dashboard/planner` of an app at `../dashboard` work in `../dashboard`.
- `workspace`, a single-crew app at `.`, works at the root.
- `ada/tech` of an app at `games/ada` in the root's own repository works in `games/ada`.

[crew list](commands.md#crew-list) reports the directory as each crew's `cwd`, and a
[wake](store.md#wakes) looks for a Codex conversation there. A session may run commands from a linked worktree with the primary
checkout as `--root`. To keep worker worktrees untracked, ignore them; see [state](#state).

### Instructions

Instructions are free Markdown describing a crew's responsibilities, which a session launcher
hands to the crew's sessions. Coordination Kit does not read their content or impose
a schema.

An instructions root is a directory, relative to the root, that holds the files directly;
Coordination Kit imposes no tree under it. An app's own `instructionsRoot` applies to that app; the
top-level `instructionsRoot` applies to every app without one, and without either the root is
`docs/crews`. In the instructions root:

- Each crew an app declares in `crews` must have its own crew instructions, `<crew>.md`.
- `<app id>.md` holds the optional app instructions. They apply to every crew of the app: in
  addition to each declared crew's own instructions, and alone for the one crew of an app without
  `crews`. An app without `crews` needs no crew instructions.

A session's full instructions are the app instructions, if any, followed by the crew's own, if
any; a launcher composes them in that order. A declared crew's instructions may not
be the file of an app's instructions, as when a crew is named like an app ID in a shared root.

```json
{
  "schema": 3,
  "apps": {
    "ada-the-navigator": {
      "short": "ada",
      "path": "../ada-the-navigator",
      "crews": ["art", "gameplay", "tech"],
      "defaultCrew": "tech",
      "instructionsRoot": "../ada-the-navigator/docs/crews"
    },
    "archies-dog-walks": {
      "short": "archie",
      "path": "../archies-dog-walks",
      "crews": ["art", "gameplay", "tech"],
      "defaultCrew": "tech"
    },
    "coordination-kit": { "path": "../coordination-kit", "short": "ck" }
  }
}
```

- `ada-the-navigator/tech` has the instructions `../ada-the-navigator/docs/crews/tech.md`, from
  the app's own `instructionsRoot`.
- `archies-dog-walks/tech` has the instructions `docs/crews/tech.md`, from the default root.
- `coordination-kit` declares no crews and needs no crew instructions.
- `docs/crews/archies-dog-walks.md`, if present, applies to every crew of `archies-dog-walks`.

[crew list](commands.md#crew-list) reports each app's instructions and each declared crew's own,
each an absolute path, or null when the file is missing. [check](commands.md#check) reports each
declared crew whose file is missing, including when the root directory is, as
`instructions-missing`, and each whose file is an app's instructions as
`instructions-name-conflict`, and exits 1. [init](commands.md#init) with several crews writes
placeholder instructions for each crew in the app's instructions root.

### One root per app

An app belongs to exactly one root. An app whose directory is not the root itself must not have
its own `coordination-kit.json`, either in its directory or at the top of its checkout: that would
make it a second root with its own journal and registry. [check](commands.md#check) reports such an
app with an `app-root-conflict` problem naming it and exits 1. Remove the
app's own file, or remove the app from one of the two roots with
[app retire](commands.md#app-retire).

## Wake failure reports

[Wake failure reports](store.md#wake-failure-reports) from `coordination-kit/watchdog` go to the
default crew of the app at `.`: its only crew for a single-crew app, such as `workspace` above, or
its `defaultCrew`. Nothing configures the recipient. Without exactly one app at `.`, or when the
registry does not bind that crew, no report is sent.

## Review

The optional `review` array holds at most one stage, the AI review. An absent field or `[]`
disables review. [AI review](../guides/ai-review.md#configure-a-review) has an example. Any other
stage is `config-invalid`: the project merges by its own procedure, and
[work close](commands.md#work-close) closes an item once its commit is on the default branch and
every CI run passed.

The AI stage, `{"type": "ai", ...}`, runs before an item is ready. `type`, `maxRounds` and
`reviewers` are required; the Boolean keys are optional and default to `false`.

| Key            | Value                                                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `runByDefault` | `true` reviews every item; `false` reviews only items that opt in. An item's `ai-review: required` or `off` overrides it. |
| `blockOnFail`  | `true` refuses ready while findings remain after the last round; `false` records them and allows ready.                   |
| `maxRounds`    | 1 to 5 review and repair rounds.                                                                                          |
| `reviewers`    | One to eight `{name, model, skill}` entries with unique names.                                                            |

- `model` is an object naming a model for `codex`, `claude` or both, at least one. The reviewer
  runs only when the review's harness is one it names, and a review whose harness no reviewer
  names is refused with `ai-review-no-reviewer`. A string `model` is `config-invalid`.
- `skill` is a global skill's slug or a path tracked in the app's checkout. A slug, letters,
  digits, `-` and `_` without `/` or `.`, names `~/.claude/skills/NAME/SKILL.md` for every
  harness and never a file in the checkout. Any other value is a path relative to the checkout
  root, such as `skills/work-review/SKILL.md`; write a root file without an extension as
  `./NAME`.

## CI

[work close](commands.md#work-close) waits for every CI run the forge reports on the released
commit and requires each to pass. There is nothing to configure.

The forge is GitHub: each checkout's remote URL names an `OWNER/REPO` repository on `github.com`.
A checkout without a remote, or whose remote names no GitHub repository, has no CI to wait for.
`gh` must be authenticated by the operator.

## State

The state directory is `.coordination-kit/` at the root, ignored by Git. One root has one journal.

Besides tracked files, Coordination Kit leaves these in a checkout:

- `.coordination-kit/` at the root, beside any other kit's `.<kit>/` folder. Git must ignore it:
  the store refuses an unignored state directory with `state-not-ignored`. The `/.*-kit/` pattern
  in `.gitignore` ignores every kit's folder. No kit writes `.gitignore`; add the pattern yourself.
- `.worktrees/<work-id>/` at each app's checkout root, an item's worker worktree. [init](commands.md#init)
  adds `/.worktrees/` to the `.git/info/exclude` of each checkout.

| Location                                                     | Git     | Content                                                                        |
| ------------------------------------------------------------ | ------- | ------------------------------------------------------------------------------ |
| `coordination-kit.json`, `package.json`, `package-lock.json` | Tracked | Apps and crews, and the kit pin for npm installs.                              |
| `<app path>/docs/work/`                                      | Tracked | Work files and decision lines.                                                 |
| `registry.json`, `registry.lock`                             | Ignored | Sessions.                                                                      |
| `coordination/`                                              | Ignored | The [journal](store.md) and its writer lock.                                   |
| `wake/`                                                      | Ignored | [Wake files](messages.md#wake-files) and channel status files.                 |
| `workspace-wakes-paused.json`, `work-sync-*.json`            | Ignored | The [wake pause](commands.md#wake-pause) marker and work sync cursors.         |
| `init.lock`, `workspace-wakes.lock`, `work-sync.lock`        | Ignored | Locks of `init`, the wake pause and `work sync`.                               |
| `artifacts/`                                                 | Ignored | Evidence files crews may cite; Coordination Kit neither writes nor reads them. |

[AI review](#review) keeps its reports and lock outside the state directory, in each app
checkout's Git common directory under `coordination-kit/ai-work-review/`, one directory per work
ID.

```text
workspace/
  .gitignore, coordination-kit.json, package.json, package-lock.json  tracked
  node_modules/                                  ignored dependency install
  .coordination-kit/                             ignored
    registry.json, registry.lock
    coordination/
    wake/
  other-kit.json, .other-kit/                    another tool's configuration and state
dashboard/
  docs/work/                                     tracked
```

Registry files use durable file replacement, and locks use `flock(1)`.

### Kit state

Coordination Kit keeps its configuration in `<root>/coordination-kit.json` and its state in
`<root>/.coordination-kit/`. Another tool that shares the root keeps its own in the sibling
`<root>/<tool>.json` and `<root>/.<tool>/`, finds the root through the `root` that
[crew list](commands.md#crew-list) reports, and keeps any per-app state inside its folder.
Coordination Kit reports no other tool's folder and creates, reads or moves nothing in it.

See the [app configuration example](https://github.com/andornaut/coordination-kit/blob/main/examples/app-config.json)
and the [workspace example](https://github.com/andornaut/coordination-kit/blob/main/examples/config.json).
