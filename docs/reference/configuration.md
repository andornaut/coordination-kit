# Configuration

The workspace root, its `coordination-kit.json` and where the kit keeps mutable state.

Configuration never holds secret values. Use the operator's existing authentication and credential
references.

## Candidate review

The optional top-level `review` array in `coordination-kit.json` lists stages
in execution order. An absent field or `[]` disables review. Each stage can
appear once. When both are present, AI must come first.

- [AI](../guides/ai-review.md#configure-a-review) runs before ready. Set
  `type` to `ai` and supply `maxRounds`, `reviewers`, `runByDefault` and `blockOnFail`.
  Per-item overrides affect only this stage.
- [PR](../guides/standalone.md#review-and-merge) uses `{"type": "pr"}` for
  standalone projects with a forge integration. Shared workspaces keep forge
  review outside Coordination Kit. External installs support AI only.

## Closed message retention

The optional top-level `compaction` object in `coordination-kit.json` contains
only `keepRecent` and `minAgeDays`. One rule applies across the workspace.
Each recipient keeps their own recent messages. The age floor also protects
newer messages. Configuration selects the [standing compaction procedure](store.md#standing-closed-history-policy)
when you run it. It schedules no work.

```json
{
  "compaction": { "keepRecent": 100, "minAgeDays": 30 }
}
```

Omit `compaction` for [ordinary compaction](store.md#filesystem-compaction-runbook).
An [explicit one-time cohort](store.md#one-time-closed-history-compaction)
uses its own selection and approvals even when the rule is configured.

## Coordinator root

Coordinator commands, including `work find`, resolve the workspace in this order.

1. `--coordinator-root DIR` or its alias `--root DIR`.
2. `COORDINATION_KIT_ROOT`, unless empty;
3. `DELIVERY_KIT_ROOT`, the variable delivery-kit's runners and existing sessions already set;
4. the working directory.

Other `work` commands use `--repository-root DIR` or `--root DIR` for the repository,
defaulting to the working directory. Their coordinator comes from `--coordinator-root DIR`
or the two environment variables above. See [command usage](commands.md#usage).

## Workspace configuration

Commit schema 1 as `coordination-kit.json` in the primary checkout. A config with a `project`
field selects [standalone mode](../guides/standalone.md#install-and-initialize). A shared config
requires an `apps` map. All checkout paths are relative to the workspace root. Convert older
workspace configuration and state before starting this reader. The shared loader refuses
coordination state in `var/`, including a journal, registry or state-root pointer.

- `apps.<id>`: report `name`, repository `path` and explicit registry `roles`, such as
  `operator` or `dashboard/tech`. The app ID need not be part of a role key.
- `kits.<id>.path` and `sharedRoles`. Put the workspace coordinator's role key in
  `sharedRoles` and bind that exact key in the registry.
- `coordinator`: the optional [coordinator](#coordinator) role.
- By default, per-app runtime state is in `.coordination-kit/apps/`, including the Delivery Kit
  runner state in `apps/<id>/bus/` that [`status`](commands.md#status) reads. Set
  `appStateRoot: "var"` to use `var/apps/`. The journal and registry stay in `.coordination-kit/`.

Registry entries and role references use the exact configured role keys.
Keep GitHub workflows, issue forms and pull request templates in their native `.github/` paths.

## Coordinator

The optional top-level `coordinator` names the role that receives coordination reports. In a
shared workspace it is any configured app role key, such as `dashboard/tech`, or a `sharedRoles`
entry. In a standalone project it is one of `project.roles`. Any other value is refused with
`must be a configured role`.

```json
{
  "schema": 1,
  "project": { "id": "dashboard", "roles": ["maintainer", "builder"] },
  "coordinator": "maintainer"
}
```

- It receives [wake failure reports](store.md#wake-failure-reports). Without a coordinator, or
  when the registry does not bind it, the store keeps no report.
- [`claude channel`](messages.md#claude-channel) without `--conversation` serves it. Its
  effective harness must then be `claude`.

## Start an app workspace

Follow [Getting started](../guides/getting-started.md#set-up-an-app-workspace) to install the
published CLI, create a registry and collect your first message. The example works
with a single app and no delivery runner. See the
[app configuration example](https://github.com/andornaut/coordination-kit/blob/main/examples/app-config.json).

Delivery Kit runs its own runner and sends notices with `msg send`. Coordination Kit reads no
Delivery Kit configuration. [`status`](commands.md#status) reads the runner's deployment state
from `apps/<id>/bus/` under the app state root.

## Start a fresh coordinator

1. Prepare the primary Git checkout with a valid `coordination-kit.json`, a pinned Coordination Kit
   dependency and its lockfile, and an ignore rule for `/.coordination-kit/`. Install the dependency with
   `npm ci`. The [minimal example](#registry-seed-example) starts with the coordinator role.
2. Establish the actual role sessions and [seed the registry](#registry-seed-example) with the
   public [registry library](libraries.md#registry-library). It initializes revision 1 from
   the supplied bindings.
3. From an active registered session, set `coordinator_root` to the absolute primary checkout
   path and run `session start`.
   A successful first write initializes the filesystem journal at `.coordination-kit/coordination/`.

```sh
node "$coordinator_root/node_modules/@andornaut/coordination-kit/dist/cli.js" \
  --root "$coordinator_root" session start
```

### Registry seed example

For a coordinator-only workspace, commit this `coordination-kit.json` in the primary checkout.

```json
{
  "schema": 1,
  "coordinator": "coordinator",
  "apps": {},
  "kits": {},
  "sharedRoles": ["coordinator"]
}
```

Run the following from that checkout after installing the pinned kit. Set `native_project_id`
and `conversation_id` to the verified project and Codex conversation IDs for this workspace.

```sh
node --input-type=module - "${native_project_id:?}" "${conversation_id:?}" <<'JS'
import { createRegistry, loadLayout } from "@andornaut/coordination-kit/build/registry";

const [, , nativeProjectId, conversationId] = process.argv;
const registry = createRegistry(() => new Date(), loadLayout(process.cwd()), {
  schema: 1,
  harness: "codex",
  host: { nativeProjectId, root: "." },
  roles: {
    "coordinator": {
      ownership: "active",
      worktree: ".",
      conversations: { codex: conversationId },
    },
  },
  operations: {},
  transfers: [],
});
console.log(JSON.stringify({ revision: registry.revision }));
JS
```

## Add a game

1. Add the game ID, display name, repository path and roles to the coordinator's committed
   `coordination-kit.json`.
2. Register the exact role sessions and worktrees with the coordinator's revision-checked
   registry writer.
3. Follow the [coordinator workspace setup guide](https://github.com/andornaut/game-coordinator/blob/main/docs/guides/setup.md#add-a-game)
   for readiness, acceptance and activation. The kit validates references and records coordination state. The coordinator
   provisions native sessions, adopts routing and controls, and authorizes scheduled delivery.

## State

The state directory is `.coordination-kit/` for standalone projects and canonical shared workspaces.
Shared workspaces have one journal in the primary checkout.
The [work journal](../guides/standalone.md#share-work-through-git) uses the ordinary source
remote independently of review settings. Keep the ignored `work-sync-*.json` cursors with
their local coordination state. The previous `taskStore` option requires offline migration.

| Location                                                                                             | Git                  | Content                                                                                               |
| ---------------------------------------------------------------------------------------------------- | -------------------- | ----------------------------------------------------------------------------------------------------- |
| `coordination-kit.json`, `package.json`, `package-lock.json`                                         | Tracked              | Project or workspace definitions, role definitions and the kit pin for npm installs.                  |
| App work files                                                                                       | Tracked              | Work definitions and decision lines.                                                                  |
| `registry.json`, `registry.lock`, `handoffs/` in the state directory                                 | Ignored              | Native bindings and role checkpoints.                                                                 |
| `coordination/`, `coordination-authority.json`, `coordination-authority.lock` in the state directory | Ignored              | [Filesystem journal and role records](store.md#filesystem-layout), authority receipt and switch lock. |
| `apps/<id>/bus/` under the app state root                                                            | Ignored              | Delivery Kit runner state.                                                                            |
| `work-protocol.json` in the state directory                                                          | Ignored              | Optional external state root for channel and wake files and artifacts.                                |
| External state root and independent backups                                                          | Outside the checkout | Transport state, artifacts, retirement archives and retained backups.                                 |

The state pointer is `{"schema":2,"stateRoot":"/abs"}`. The 2.1 shape (`schema` 1 with
`workspaceId` and `generation`) is still read. The configured root must be absolute and outside
every configured repository, registered worktree and Git checkout (`state-root-excluded`).
A malformed pointer is `invalid-state-root-config`. Without a pointer, `wake/`,
`channel/`, `artifacts/` and any retirement `archive/` are under the selected state directory.
The journal stays in the primary checkout.

Example app workspace and sibling repository. See the
[filesystem layout](store.md#filesystem-layout) for journal and role records.

```text
workspace/
  .gitignore, coordination-kit.json, package.json, package-lock.json  tracked
  node_modules/                                  ignored dependency install
  .coordination-kit/                             ignored
    registry.json, registry.lock, handoffs/
    coordination-authority.json, coordination/
    apps/dashboard/bus/                          Delivery Kit runner state
    work-protocol.json                           optional external state pointer
dashboard/
  docs/work/                                     tracked
```

Registry and authority metadata use durable file replacement. The journal uses
[batch publication](store.md#filesystem-layout). State locks use `flock(1)`.
