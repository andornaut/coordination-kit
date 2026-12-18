# Configuration

The root's committed `coordination-kit.json` and where the kit keeps mutable state.

Configuration never holds secret values. Use the operator's existing authentication and credential
references.

## The configuration file

`coordination-kit.json` sits at the [root](commands.md#root): the primary checkout of a project, or
a workspace checkout that coordinates several apps. A project and a workspace use the same file,
schema 2.

```json
{
  "schema": 2,
  "briefRoot": "docs/roles",
  "apps": {
    "dashboard": {
      "name": "Dashboard",
      "short": "dash",
      "path": "../dashboard",
      "roles": ["planner", "builder"],
      "defaultRole": "planner"
    },
    "workspace": { "path": "." }
  }
}
```

| Key              | Required | Value                                                                           |
| ---------------- | -------- | ------------------------------------------------------------------------------- |
| `schema`         | Yes      | `2`.                                                                            |
| `apps`           | Yes      | At least one app; see [apps and roles](#apps-and-roles).                        |
| `briefRoot`      | No       | The directory holding role briefs; see [role briefs](#role-briefs).             |
| `review`         | No       | Review stages for work items and the PR merge method; see [review](#review).    |
| `defaultBranch`  | No       | Deprecated override of the [default branch](#default-branch).                   |
| `remote`         | No       | The Git remote for the work journal, the forge and `status`, default `origin`.  |
| `requiredChecks` | No       | CI checks a landing needs; see [required checks](#required-checks).             |
| `renamed`        | No       | Former app IDs and role keys with their current names; see [renamed](#renamed). |

Unknown keys are refused. Each problem is reported with its JSON pointer. The removed keys
`project`, `kits`, `sharedRoles`, `compaction`, `timezone`, `wakeMinutes`, `appStateRoot`, and
the `provider`, `repository` and `hostname` of `integration`, are refused with the change that
replaces them. The deprecated `coordinator` is accepted with any value and ignored, and
[check](commands.md#check) notes it. See [wake failure reports](#wake-failure-reports). The
deprecated `integration` is mapped to the keys that replace it and noted the same way; see
[required checks](#required-checks). The deprecated
`defaultBranch` still overrides the [default branch](#default-branch) and is noted the same way.

### Default branch

Each app's default branch, the branch its work items land on, is derived from its checkout:

1. The branch `refs/remotes/<remote>/HEAD` names, where `<remote>` is `remote`.
2. Without that remote, the primary checkout's current branch.
3. Otherwise `main`. [check](commands.md#check) reports the app with a `branch-unresolved` finding
   and exits 1: run `git remote set-head <remote> --auto`, or check out the default branch in a
   checkout without a remote.

A clone has the remote's HEAD ref; a checkout whose remote was added later needs `set-head`.
`status`, `work`, AI review and [role list](commands.md#role-list) use the same branch. `defaultBranch` is deprecated.

## Apps and roles

An app is a unit of identity with its own work files: a product, a kit, or the workspace itself.
Its key in `apps` is the app ID.

- `path` (required): the app's directory relative to the root, inside some Git checkout. Several
  apps may share a checkout. A project is one app at `"."`. A path that normalizes to the root,
  such as `./`, is the app at `.` everywhere: for owners outside every app in `status`, for
  [wake failure reports](#wake-failure-reports) and for the store's upgrade marker.
- `name`: display name, default the app ID; `role list` reports it.
- `short`: a short name other tools use in labels, such as Workspace Kit's window names; default
  the app ID. It is a slug like an app ID. Two apps may not share one, and an app's `short` may not
  be another app's ID (`config-invalid`). Coordination Kit only reports it, in
  [role list](commands.md#role-list); it is not an address.
- `roles`: two or more role names. Omit it for a single-role app. `default` is reserved: it names
  a single-role app's one role, for its [worktree](#role-worktrees) only.
- `defaultRole`: one of `roles`, required with `roles`, so adding a role means choosing one. It is
  the role `msg send --to APP --default-role` and `join APP --default-role` use, and the owner
  [work propose](commands.md#work-propose) records without `--owner`. A single-role app takes no `defaultRole`: its one role is the default.
- `briefRoot`: the directory holding this app's [role briefs](#role-briefs), relative to the root.
  It overrides the top-level `briefRoot` for this app.

A single-role app has one role whose key is the app ID, such as `workspace`. An app with roles has
one role key per role, `APP/ROLE`, such as `dashboard/builder`. These keys are the keys of the
[registry](registry.md); an [address](commands.md#addresses) `APP` targets every role of the app.

Adding `roles` to a single-role app changes its role key from `APP` to `APP/ROLE`. Until the
registry follows, every command that reads it refuses with `registry-role-unconfigured`, its
`reason` naming the stale key `APP`. With the app's sessions stopped, rename that
key under `roles` in `.coordination-kit/registry.json` to the role it now names, such as
`dashboard/builder`, keeping its record, and rename `.coordination-kit/handoffs/APP/` to
`.coordination-kit/handoffs/APP/ROLE/` if it exists. Removing `roles` needs the reverse rename.

App IDs and role names are slugs: lowercase letters, digits, dashes and underscores, starting
with a letter or digit, at most 64 characters (`^[a-z0-9][a-z0-9_-]{0,63}$`). A slash, whitespace,
an uppercase letter or a leading dash or underscore is refused with an error naming the value.

The roles `coordination-kit/operator` and `coordination-kit/watchdog` are reserved: no app may
declare, bind or send as them. A plain shell writes as the
[operator](commands.md#identity), and the watchdog sends the store's own reports. An app with the
ID `coordination-kit` keeps its default role, addressed as `coordination-kit`.

### Role worktrees

Every role works in a linked worktree of its app's repository at `<app dir>/.worktrees/<role>`,
where `<app dir>` is the app's `path` resolved against the root. `<role>` is the role's name, and
`default` for a single-role app, whose address stays `APP`. The worktree is derived from the
configuration, never stored: [role list](commands.md#role-list) reports it, and nothing can point
a role elsewhere. In a workspace and in a standalone project alike, the app at `.` works in
`.worktrees/<role>` at the root.

For example:

- `dashboard/builder` of an app at `../dashboard` works in `../dashboard/.worktrees/builder`.
- `workspace`, a single-role app at `.`, works in `.worktrees/default`.
- `ada/tech` of an app at `games/ada` in the root's own repository has the worktree
  `games/ada/.worktrees/tech` and works in `games/ada/.worktrees/tech/games/ada`.

The worktree checks out the whole repository, so an app below its checkout's root (a monorepo)
works in the same subdirectory inside it: the working directory is the worktree joined with the
app's path relative to its checkout's root. The app directory in each path keeps the worktrees of
different apps in one repository apart.

Coordination Kit never creates a worktree. Whoever sets up a role runs
`git worktree add <app dir>/.worktrees/<role>` first. Until the working directory exists,
[join](commands.md#join) syncs the role's skills into the app's directory and a
[wake](store.md#wakes) looks for its Codex conversation there, and
[role check](commands.md#role-check) reports the role as `worktree-missing`. To keep every
`.worktrees/` directory untracked, add the `.worktrees/` pattern to `.gitignore`; no kit writes it.

### Role briefs

A brief is free Markdown describing a role's responsibilities, which other tools such as Workspace
Kit hand to the role's sessions. Coordination Kit does not read its content or impose a schema.

A brief root is a directory, relative to the root, that holds brief files directly; Coordination
Kit imposes no tree under it. An app's own `briefRoot` applies to that app; the top-level
`briefRoot` is the fallback for every app without one. In its brief root:

- Each role an app declares in `roles` must have its own brief, `<role>.md`.
- `<app id>.md` is the optional app brief. It applies to every role of the app: in addition to
  each declared role's own brief, and as the only brief of the one role of an app without
  `roles`. An app without `roles` needs no brief.

A session's full brief is the app brief, if any, followed by the role's own brief, if any; tools
such as Workspace Kit compose them in that order. A declared role's brief may not be the file of
an app's brief, as when a role is named like an app ID in a shared brief root.

```json
{
  "schema": 2,
  "briefRoot": "docs/roles",
  "apps": {
    "ada-the-navigator": {
      "path": "../ada-the-navigator",
      "roles": ["art", "gameplay", "tech"],
      "defaultRole": "tech",
      "briefRoot": "../ada-the-navigator/docs/roles"
    },
    "archies-dog-walks": {
      "path": "../archies-dog-walks",
      "roles": ["art", "gameplay", "tech"],
      "defaultRole": "tech"
    },
    "coordination-kit": { "path": "../coordination-kit" }
  }
}
```

- `ada-the-navigator/tech` has the brief `../ada-the-navigator/docs/roles/tech.md`, from the app's
  own `briefRoot`.
- `archies-dog-walks/tech` has the brief `docs/roles/tech.md`, from the top-level `briefRoot`.
- `coordination-kit` declares no roles and needs no brief.
- `docs/roles/archies-dog-walks.md`, if present, applies to every role of `archies-dog-walks`.

[role list](commands.md#role-list) reports each app's brief and each declared role's own brief,
each an absolute path, or null when the file is missing or no brief root applies.
[check](commands.md#check) reports each declared role without a brief root as
`brief-root-missing`, each whose file is missing as `brief-missing`, and each whose file is an
app's brief as `brief-name-conflict`, and exits 1.
[init](commands.md#init) with several roles sets `"briefRoot": "docs/roles"` and writes a
placeholder brief for each role.

### One root per app

An app belongs to exactly one root. An app whose directory is not the root itself must not have
its own `coordination-kit.json`, either in its directory or at the top of its checkout: that would
make it a second root with its own journal and registry. [check](commands.md#check) reports such an
app with an `app-root-conflict` finding naming it and exits 1. Remove the
app's own file, or remove the app from one of the two configurations.

## Wake failure reports

[Wake failure reports](store.md#wake-failure-reports) from `coordination-kit/watchdog` go to the
default role of the app at `.`: its only role for a single-role app, such as `workspace` above, or
its `defaultRole`. Nothing configures the recipient. Without an app at `.`, or when the registry
does not bind that role, no report is sent.

## Renamed

[rename](commands.md#rename) records each former name in `renamed`, an object from the former app
ID or role key to its current one, such as `{"game-coordinator": "games-workspace"}` or
`{"dashboard/builder": "dashboard/maker"}`. History recorded under a former name reads under the
current one: a former app ID maps the app's roles too. A work file's `owner` and an `APP:WORK_ID`
reference with a former name resolve the same way. A former name maps to a configured name of the
same kind, is never configured again and is not an address. A later rename updates the entries
that name the renamed identity, so each entry names a current one. Keep the entries: removing one
leaves its history under the former name.

## Review

The optional `review` array lists work item review stages in execution order. An absent field or
`[]` disables review. Each stage appears at most once, and AI comes before PR.

- `{"type": "ai", "runByDefault", "blockOnFail", "maxRounds", "reviewers"}` runs before an item is
  ready. `maxRounds` is 1 to 5 and `reviewers` lists one to eight `{name, model, skill}` entries.
  [work propose](commands.md#work-propose) `--ai-review required|off` overrides it per item. See
  [AI review](../guides/ai-review.md#configure-a-review).
- `{"type": "pr", "mergeMethod"}` lands proposed items through a pull or merge request; see
  [review and merge](../guides/standalone.md#review-and-merge). The optional `mergeMethod` is
  GitHub's merge method for the pull request: `merge`, `squash` or `rebase`. A GitLab project
  refuses it.

A reviewer's `model` object names a model for `codex`, `claude` or both, at least one. The
reviewer runs only when the review's harness is one it names, and a review whose harness no
reviewer names is refused with `ai-review-no-reviewer`. See
[reviewers per harness](../guides/ai-review.md#choose-reviewers-per-harness) for an example.

The string form, `"model": "NAME"`, is deprecated. It runs with Codex from either harness, and
[check](commands.md#check) lists it in its `notes` as `config-deprecated`. The guide describes its
[replacement](../guides/ai-review.md#choose-reviewers-per-harness).

## Required checks

The optional `requiredChecks` lists unique CI check names for every app's checkout.
[work merge](commands.md#work-merge) without PR review requires them to have passed on the
candidate head, and [work verify](commands.md#work-verify) requires them to pass on the merge
commit.

The forge and project come from each checkout's remote URL: GitHub for `github.com`, else GitLab,
including self-managed hosts and subgroups. A remote that names no forge project refuses forge steps
with `project-forge-unconfigured`. `gh` or `glab` must be authenticated by the operator.

The `integration` object is deprecated and still accepted: `integration.requiredChecks` becomes
`requiredChecks`, and `integration.mergeMethod` becomes the `mergeMethod` of the
`{"type": "pr"}` [review](#review) stage, or nothing without one. A value set in both places is
`config-invalid`. [check](commands.md#check) lists `integration` in its `notes` as
`config-deprecated`. Move its values to the new keys and remove it.

## State

The state directory is `.coordination-kit/` at the root, ignored by Git. One root has one journal.

Besides tracked files, Coordination Kit leaves these in a checkout:

- `.coordination-kit/` at the root, beside any other kit's `.<kit>/` folder. Git must ignore it:
  the store refuses an unignored state directory with `state-not-ignored`. The `/.*-kit/` pattern
  in `.gitignore` ignores every kit's folder. No kit writes `.gitignore`; add the pattern yourself.
- `<app dir>/.worktrees/<role>/`, each role's [worktree](#role-worktrees), and
  `.worktrees/<app>-<id>/` at each app's checkout root, the linked worktree
  [work file --write](commands.md#work-file) creates for a proposed item. A `.worktrees/` pattern
  in `.gitignore` ignores both.

| Location                                                                      | Git     | Content                                                                   |
| ----------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------- |
| `coordination-kit.json`, `package.json`, `package-lock.json`                  | Tracked | Apps and roles, and the kit pin for npm installs.                         |
| `<app path>/docs/work/`                                                       | Tracked | Work files and decision lines.                                            |
| `registry.json`, `registry.lock`, `handoffs/`                                 | Ignored | Session bindings and role checkpoints.                                    |
| `coordination/`, `coordination-authority.json`, `coordination-authority.lock` | Ignored | The [journal and role records](store.md), authority receipt and lock.     |
| `wake/`, `channel/`, `artifacts/`                                             | Ignored | [Wake files](messages.md#wake-files), channel status files and artifacts. |
| `workspace-wakes-paused.json`, `work-sync-*.json`                             | Ignored | The [wake pause](commands.md#wake-pause) marker and work sync cursors.    |

A `var/` directory holding a journal, registry or state pointer is refused as an unfinished
layout migration.

Every record stays in the state directory. While `.coordination-kit/work-protocol.json` names an
external state root, every command that reads the state refuses with `external-state-root`. With
every writer stopped, move that root's Coordination Kit entries (`wake/`, `channel/`, `artifacts/`,
`review-deliver/`, `checkout-rebind-ID.json`, `coordination.db` and its sidecars) into
`.coordination-kit/` under the same names, stopping if one already exists there. Then delete
`work-protocol.json` and run [store rebuild](commands.md#store-rebuild).

```text
workspace/
  .gitignore, coordination-kit.json, package.json, package-lock.json  tracked
  node_modules/                                  ignored dependency install
  .coordination-kit/                             ignored
    registry.json, registry.lock, handoffs/
    coordination-authority.json, coordination/
    wake/, channel/, artifacts/
  delivery-kit.json, .delivery-kit/              another kit's configuration and state
dashboard/
  docs/work/                                     tracked
```

Registry and authority files use durable file replacement, and locks use `flock(1)`.

### Kit state

Kits share one root. Each kit keeps its configuration in `<root>/<kit>.json` and its state in its
own sibling folder `<root>/.<kit>/`: `coordination-kit.json` and `.coordination-kit/`,
`delivery-kit.json` and `.delivery-kit/`, `workspace-kit.json` and `.workspace-kit/`. Other kits
derive their folder from the `root` that [role list](registry.md#role-list) reports, and keep
per-app state inside it, such as Delivery Kit's `.delivery-kit/apps/<id>/bus/`. Coordination Kit
reports no other kit's folder and creates, reads or moves nothing in it. The `.gitignore` pattern
`/.*-kit/` ignores every kit's state folder; the user adds it.

See the [app configuration example](https://github.com/andornaut/coordination-kit/blob/main/examples/app-config.json)
and the [workspace example](https://github.com/andornaut/coordination-kit/blob/main/examples/config.json).
