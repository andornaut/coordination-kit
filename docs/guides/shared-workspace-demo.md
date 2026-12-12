# Shared workspace demos

Use the same Dashboard app and two roles throughout. The **planner** records the user's
approval and reviews changes. The **builder** owns the work item and records its progress.
These labels identify roles in the registry. Either role can be filled by a person working
from its registered Codex or Claude session.

## Demo 1: Set up the workspace and exchange a message

### Operator: create the checkouts

Use a disposable directory and set `kit_archive_url` to the archive URL for the
[verified release](getting-started.md#get-the-cli). Git needs an author name and email
to make the example commits. The local bare repository gives the demo a place to publish
Dashboard changes.

```sh
demo=$(mktemp -d)
workspace="$demo/coordinator"
app="$demo/dashboard"
git init -b main "$workspace"
git init -b main "$app"
git init --bare "$demo/published-dashboard.git"
git -C "$app" remote add origin "$demo/published-dashboard.git"
printf '# Dashboard\n' > "$app/README.md"
git -C "$app" add README.md
git -C "$app" commit -m 'Create Dashboard'
git -C "$app" push -u origin main
printf 'Coordinator: %s\nDashboard: %s\n' "$workspace" "$app"
```

### Operator: install the kit and configure the roles

This workspace has one app and two exact role keys. The roles can use their own inboxes
without privileged grants. Scheduled reviews are disabled for the demo.

```sh
cd "$workspace"
npm init -y
npm install --ignore-scripts --save-dev "${kit_archive_url:?}"
printf '/node_modules/\n/.coordination-kit/\n' > .gitignore
cat > coordination-kit.json <<'JSON'
{
  "schema": 1,
  "timezone": "UTC",
  "wakeMinutes": [],
  "apps": {
    "dashboard": {
      "name": "Dashboard",
      "path": "../dashboard",
      "roles": ["planner", "builder"]
    }
  },
  "kits": {},
  "sharedRoles": [],
  "permissions": {}
}
JSON
git add .gitignore package.json package-lock.json coordination-kit.json
git commit -m 'Configure the Dashboard workspace'
```

### Operator: bind two sessions

Start two sessions from the Dashboard checkout and identify their native conversation IDs
using the harness documentation. Set `planner_id` and `builder_id` to those IDs and
`native_project_id` to the workspace's verified native project ID. This transcript uses
Codex. For Claude, use `claude` for the registry harness and both conversation keys.
Seed the registry once from the coordinator checkout.

```sh
cd "$workspace"
node --input-type=module - "${native_project_id:?}" "${planner_id:?}" "${builder_id:?}" <<'JS'
import { createRegistry, loadLayout } from "@andornaut/coordination-kit/build/registry";

const [, , nativeProjectId, planner, builder] = process.argv;
const registry = createRegistry(() => new Date(), loadLayout(process.cwd()), {
  schema: 1,
  harness: "codex",
  host: { nativeProjectId, root: "." },
  roles: {
    planner: {
      ownership: "active",
      worktree: "../dashboard",
      conversations: { codex: planner },
    },
    builder: {
      ownership: "active",
      worktree: "../dashboard",
      conversations: { codex: builder },
    },
  },
  operations: {},
  transfers: [],
});
console.log(JSON.stringify({ revision: registry.revision }));
JS
```

Expect revision `1`. In each participant's shell, set `workspace` and `app` to the paths
printed earlier. Define these shortcuts in both sessions. `ck` addresses the coordinator.
`app_work` reads the app's work files and uses the coordinator's journal.

```sh
kit="$workspace/node_modules/@andornaut/coordination-kit/dist/cli.js"
ck() { node "$kit" --root "$workspace" "$@"; }
app_work() { COORDINATION_KIT_ROOT="$workspace" node "$kit" --root "$app" work "$@"; }
ck session start
```

The two replies identify `planner` and `builder` respectively. If the harness does not
export the session ID, pass that session's registered ID as `--native-id ID` to caller-bound
commands, as described in [session startup](getting-started.md#start-or-resume-a-registered-session).

### Planner sends, builder collects

In the planner session, send a test message.

```sh
ck msg send --to builder --body 'Dashboard workspace is ready.'
```

In the builder session, pull the inbox. Copy the returned message ID to `setup_note_id`.
The read records `delivered`. Closing the message records `handled`.

```sh
ck inbox --include-body
ck msg done "${setup_note_id:?}"
```

The inbox works even if the wake is guarded or unavailable. Use the same two sessions for
the next demo.

## Demo 2: Add, deliver and verify a work item

### Planner: add the approved scope

After the user approves the change, add the tracked work file and its design index.
The sample approval below stands for that decision. The builder will be able to start the
item once the work file is on the app's local `main`. Take turns editing the shared app
checkout in this demo.

```sh
cd "$app"
mkdir -p docs/design docs/work
cat > docs/design/help.md <<'MD'
# Dashboard help

| ID | Title | Link |
| --------- | ----- | ---- |
| dash-0001 | Document how to open Dashboard | [dash-0001](../work/dash-0001.md) |
MD
cat > docs/work/dash-0001.md <<'MD'
---
id: dash-0001
title: Document how to open Dashboard
status: approved
approved: user, demo approval
design: help
owner: builder
shipment: source
---

## Scope

Tell readers where to get the Dashboard URL.

## Criteria

The README says to use the URL provided by the workspace operator.

## Verification

Check that the exact README line is present in the integrated commit.
MD
app_work check
git add docs/design/help.md docs/work/dash-0001.md
git commit -m 'Approve Dashboard README work'
ck msg send --to builder --link work=dashboard:dash-0001 \
  --body 'dash-0001 is approved on Dashboard main.'
ck status --scope app:dashboard --format markdown
```

The status report lists `dash-0001` as approved. The work file supplies the approved
scope and owner. The message tells the builder it is ready to start.

### Builder: claim the item and prepare the change

Read the assignment and set `assignment_id` to its message ID. Start the exact item,
close the assignment message, then make the change on a branch.

```sh
ck inbox --include-body
app_work start dash-0001
ck msg done "${assignment_id:?}" --work dash-0001
cd "$app"
git switch -c demo/dash-0001
printf '\nOpen the Dashboard URL provided by your workspace operator.\n' >> README.md
git add README.md
git commit -m 'Document how to open Dashboard'
candidate=$(git rev-parse HEAD)
git show "$candidate:README.md" |
  grep -Fx 'Open the Dashboard URL provided by your workspace operator.'
app_work evidence dash-0001 --stage implemented --sha "$candidate"
app_work ready dash-0001
ck msg send --to planner --link work=dashboard:dash-0001 --link "commit=$candidate" \
  --body 'Dashboard README change is ready for review.'
```

The store records the item as ready. The planner still needs to review and integrate
the candidate.

### Planner: review and publish the exact change

Read the handoff, set `review_id` to its message ID, and set `candidate` to the commit
in its link. Review the diff before fast-forwarding and publishing it. Close the handoff
when that work is complete.

```sh
ck inbox --include-body
cd "$app"
git diff main..."$candidate" -- README.md
git switch main
git merge --ff-only "$candidate"
git push origin main
ck msg done "${review_id:?}" --work dash-0001
```

### Builder: verify the published revision and close the item

Set `candidate` to the same revision and confirm it is the integrated and published
head. Record that SHA as the merge and verification evidence. The subsequent work-file
commit records the outcome.

```sh
cd "$app"
git fetch origin main
test "$(git rev-parse main)" = "$candidate"
test "$(git rev-parse origin/main)" = "$candidate"
git show "$candidate:README.md" |
  grep -Fx 'Open the Dashboard URL provided by your workspace operator.'
app_work evidence dash-0001 --stage merged --sha "$candidate"
app_work evidence dash-0001 --stage verified --sha "$candidate" --ref "git:$candidate"

sed 's/^status: approved$/status: done/' docs/work/dash-0001.md > docs/work/dash-0001.tmp
mv docs/work/dash-0001.tmp docs/work/dash-0001.md
printf '\n## Outcome\n\nVerified the README line on published commit %s.\n' "$candidate" \
  >> docs/work/dash-0001.md
app_work check
git add docs/work/dash-0001.md
git commit -m 'Close verified Dashboard README work'
git push origin main
app_work finish dash-0001
app_work show dash-0001
ck status --scope app:dashboard --format markdown
```

`work show` reports a done work file and a finished store record. In the status report,
the Dashboard **Done** section contains a line like this, with the actual abbreviated
landing SHA in place of `SHA`:

```text
- dash-0001: Document how to open Dashboard (done; landed SHA; source published and verified)
```

You can inspect either view again without changing the inbox or work state.
