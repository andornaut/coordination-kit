# Configuration

The workspace root, its `coordination-kit.json`, the fields of an app's `delivery-kit.json`
that coordination reads, and where the kit keeps mutable state.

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

[Scheduled reviews](review.md#review-route) use separate routing settings.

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
coordination state in `var/`, including a journal, registry, route or state-root pointer.

- `timezone` and `wakeMinutes` (integers 0 to 59): the scheduled review minutes. An empty
  `wakeMinutes` schedules no review.
- `apps.<id>`: report `name`, repository `path` and explicit registry `roles`, such as
  `operator` or `dashboard/tech`. The app ID need not be part of a role key.
- `apps.<id>.events`: the optional [event source](#event-source) for the app's runner.
- `kits.<id>.path` and `sharedRoles`. Put the workspace coordinator's role key in
  `sharedRoles` and bind that exact key in the registry.
- By default, per-app runtime state is in `.coordination-kit/apps/` and shared review
  state is in `.coordination-kit/reviews/`. Set `appStateRoot: "var"` to use
  `var/apps/`. The review state, journal and registry stay in `.coordination-kit/`.

Registry entries, review routes and recipient references use the exact configured role keys.
Keep GitHub workflows, issue forms and pull request templates in their native `.github/` paths.

## Event source

The optional `events` object names a runner's bus directory and the roles that receive its
events. A shared workspace sets it on `apps.<id>`. A standalone project sets it at the top level,
which also configures the project as an app for `events ingest`. All three fields are required.

- `path`: the bus directory, relative to the checkout root. It must stay inside the checkout.
  The runner writes its event logs there, and `events ingest` keeps its cursor, quarantine and
  lock there.
- `recipient`: a registered role key. It receives the app's events and, when the app hosts the
  route, its scheduled reviews. `claude channel` defaults to it.
- `workerParents`: a list of unique role keys, possibly empty.

```json
{
  "apps": {
    "dashboard": {
      "name": "Dashboard",
      "path": "../dashboard",
      "roles": ["operator", "dashboard/tech"],
      "events": {
        "path": "var/apps/dashboard/bus",
        "recipient": "operator",
        "workerParents": ["dashboard/tech"]
      }
    }
  }
}
```

A standalone project uses the same object at the top level:

```json
{
  "schema": 1,
  "project": { "id": "dashboard", "roles": ["maintainer", "builder"] },
  "events": { "path": "runner/bus", "recipient": "maintainer", "workerParents": [] }
}
```

With `events` present, Coordination Kit takes routing roles only from it and never reads the
app's `delivery-kit.json`. Without it, routing roles come from `delivery-kit.json` `reports` and
the bus stays at `apps/<id>/bus/` under the app state root. `events ingest` remains an explicit
one-shot command with no schedule. See [move routing roles into events](../guides/upgrading.md#move-routing-roles-into-events).

## App `delivery-kit.json`

Delivery Kit owns and validates the full `delivery-kit.json` file. For an app without an
[event source](#event-source), Coordination Kit reads `schema` and `reports` for runner events
and shared schema 2 review routes. For a project
or app that only coordinates agents, use a [direct review route](review.md#review-route).
That route carries its recipient in Coordination Kit configuration.

Coordination Kit's compatibility reader also accepts an app file with only the reporting
fields:

```json
{
  "schema": 1,
  "reports": { "scheduledTicks": false, "recipient": "operator", "workerParents": [] }
}
```

This kit uses only `reports`:

- `project`: an optional legacy display name. Both readers still validate a supplied value.
  Coordination reports take the display name from the workspace entry's `name`.
- `scheduledTicks`: whether the app's runner reports scheduled departure slots.
- `recipient`: a registered role key. It receives the app's events and, when the app hosts the
  route, its scheduled reviews. `claude channel` defaults to it.
- `workerParents`: required list of role references retained for configuration compatibility. The
  current scheduled review derives native coverage from the registry.

## Start an app workspace

Follow [Getting started](../guides/getting-started.md#set-up-an-app-workspace) to install the
published CLI, create a registry and collect your first message. The example works
with a single app and no delivery runner. See the
[app configuration example](https://github.com/andornaut/coordination-kit/blob/main/examples/app-config.json).

For Delivery Kit-managed scheduling and delivery, commit a `delivery-kit.json` in each participating
app and give the app an [event source](#event-source) in `apps.<id>.events` whose `recipient` is
the exact configured role key. Set `wakeMinutes` in workspace configuration and add the
[local review route](review.md#review-route). The runner calls the Coordination Kit CLI installed
in the coordinator checkout for review delivery and event ingest. Keep the existing route,
recipient bindings and runner controls. See [runner compatibility](../guides/upgrading.md#upgrade-a-shared-workspace).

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
  "timezone": "America/Toronto",
  "wakeMinutes": [],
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
   `coordination-kit.json`. The game repository supplies its own committed `delivery-kit.json`.
2. Register the exact role sessions and worktrees with the coordinator's revision-checked
   registry writer. Set `apps.<id>.events.recipient` to a registered role. Any optional review membership
   uses the same role keys in the coordinator's local [route](review.md#review-route).
3. Follow the [coordinator workspace setup guide](https://github.com/andornaut/game-coordinator/blob/main/docs/guides/setup.md#add-a-game)
   for readiness, acceptance and activation. The kit validates references and records coordination state. The coordinator
   provisions native sessions, adopts routing and controls, and authorizes scheduled delivery.

## State

The state directory is `.coordination-kit/` for standalone projects and canonical shared workspaces.
Shared workspaces have one journal in the primary checkout.
The [work journal](../guides/standalone.md#share-work-through-git) uses the ordinary source
remote independently of review settings. Keep the ignored `work-sync-*.json` cursors with
their local coordination state. The previous `taskStore` option requires offline migration.

| Location                                                                                             | Git                  | Content                                                                                                 |
| ---------------------------------------------------------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------- |
| `coordination-kit.json`, `package.json`, `package-lock.json`                                         | Tracked              | Project or workspace definitions, role definitions and the kit pin for npm installs.                    |
| `delivery-kit.json` and app work files                                                               | Tracked              | Delivery and reporting configuration, work definitions and decision lines.                              |
| `registry.json`, `registry.lock`, `route.json`, `handoffs/` in the state directory                   | Ignored              | Native bindings, review routing and role checkpoints.                                                   |
| `coordination/`, `coordination-authority.json`, `coordination-authority.lock` in the state directory | Ignored              | [Filesystem journal and role records](store.md#filesystem-layout), authority receipt and switch lock.   |
| `apps/<id>/bus/` under the app state root, or `events.path`                                          | Ignored              | Runner state and event logs, ingest cursor and quarantine, review result receipts and decision markers. |
| `reviews/` under the app state root for shared workspaces                                            | Ignored              | Local review and inbox diagnostics, acknowledgements and retentions.                                    |
| `work-protocol.json` in the state directory                                                          | Ignored              | Optional external state root for channel and wake files and artifacts.                                  |
| External state root and independent backups                                                          | Outside the checkout | Transport state, artifacts, retirement archives and retained backups.                                   |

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
    registry.json, registry.lock, route.json, handoffs/
    coordination-authority.json, coordination/
    reviews/, review-deliver/dashboard/
    apps/dashboard/bus/
      events.jsonl, events.cursor
    work-protocol.json                           optional external state pointer
dashboard/
  delivery-kit.json, docs/work/                   tracked
```

Only the runner writes `events.jsonl` and its rotated `events.<epochSeconds>.jsonl` logs.
`events ingest` owns `events.cursor`, `events.quarantine.jsonl` and `events.ingest.lock`. See
[runner events](store.md#runner-events). The bus `unblock/` keeps the compatible review lock,
legacy review receipts and recipient decision records. New [review receipts](review.md#cli-seam)
use the configured Coordination Kit state root.

Registry and authority metadata use durable file replacement. The journal uses
[batch publication](store.md#filesystem-layout). State locks use `flock(1)`.
