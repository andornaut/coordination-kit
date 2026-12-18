# Shared workspace demos

Use the same Dashboard app and two roles throughout. The **planner** records the user's
approval and reviews changes. The **builder** owns the work item and records its progress.
Their addresses are `dashboard/planner` and `dashboard/builder`. Either role can be filled by a
person working from a Codex or Claude session.

## Demo 1: Set up the workspace and exchange a message

### Operator: create the checkouts

Use a disposable directory and set `kit_archive_url` to the archive URL for the
[verified release](getting-started.md#get-the-cli). Git needs an author name and email to make
the example commits. The local bare repository gives the demo a place to publish Dashboard
changes.

```sh
demo=$(mktemp -d)
workspace="$demo/workspace"
app="$demo/dashboard"
git init -b main "$workspace"
git init -b main "$app"
git init --bare "$demo/published-dashboard.git"
git -C "$app" remote add origin "$demo/published-dashboard.git"
printf '# Dashboard\n' > "$app/README.md"
git -C "$app" add README.md
git -C "$app" commit -m 'Create Dashboard'
git -C "$app" push -u origin main
printf 'Workspace: %s\nDashboard: %s\n' "$workspace" "$app"
```

### Operator: install the kit and configure the roles

The workspace has one app with two roles. `defaultRole` names the builder as the role that
`msg send --to dashboard --default-role` and `join dashboard --default-role` use; elsewhere
`dashboard` means both roles. The workspace has no app at `.`, so no role receives
[wake failure reports](../reference/configuration.md#wake-failure-reports). Each declared role
needs a [brief](../reference/configuration.md#role-briefs) in the brief root, `docs/roles/`.

```sh
cd "$workspace"
npm init -y
npm install --ignore-scripts --save-dev "${kit_archive_url:?}"
printf '/node_modules/\n/.*-kit/\n' > .gitignore
cat > coordination-kit.json <<'JSON'
{
  "schema": 2,
  "briefRoot": "docs/roles",
  "apps": {
    "dashboard": {
      "name": "Dashboard",
      "path": "../dashboard",
      "roles": ["planner", "builder"],
      "defaultRole": "builder"
    }
  }
}
JSON
mkdir -p docs/roles
printf '# Planner\n\nRecords approvals and reviews changes.\n' > docs/roles/planner.md
printf '# Builder\n\nOwns work items and records their progress.\n' > docs/roles/builder.md
git add .gitignore package.json package-lock.json coordination-kit.json docs/roles
git commit -m 'Configure the Dashboard workspace'
```

### Participants: join two sessions

Start two agent sessions in the Dashboard checkout. In each participant's shell, set `workspace`
and `app` to the paths printed earlier and define the helper. `ck` always uses the workspace as
its root.

```sh
kit="$workspace/node_modules/@andornaut/coordination-kit/dist/cli.js"
ck() { node "$kit" --root "$workspace" "$@"; }
cd "$app"
```

In the planner session, run `ck join dashboard/planner`. In the builder session, run
`ck join dashboard/builder`. The first `join` creates the registry and each binds its session to
its role. Each role's worktree is derived, `$app/.worktrees/planner` and `$app/.worktrees/builder`;
until those exist, `join` syncs the skills into the Dashboard checkout. The replies name
`dashboard/planner` and `dashboard/builder`. `ck role list` prints both roles with their
conversations.

### Planner sends, builder collects

In the planner session, send a test message.

```sh
ck msg send --to dashboard/builder --body 'Dashboard workspace is ready.'
```

In the builder session, pull the inbox and copy the returned message ID to `setup_note_id`. The
read records `delivered`. Closing the message records `handled`.

```sh
ck msg inbox
ck msg close "${setup_note_id:?}"
```

The inbox works even if the wake is guarded or unavailable. Use the same two sessions for the
next demo.

## Demo 2: Add, deliver and verify a work item

### Planner: add the approved scope

After the user approves the change, add the tracked work file and its design index on the app's
`main`. The sample approval below stands for that decision. Take turns editing the shared app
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
owner: dashboard/builder
shipment: source
---

## Scope

Tell readers where to get the Dashboard URL.

## Criteria

The README says to use the URL provided by the workspace operator.

## Verification

Check that the exact README line is present in the integrated commit.
MD
git add docs/design/help.md docs/work/dash-0001.md
git commit -m 'Approve Dashboard README work'
ck check dashboard
ck msg send --to dashboard/builder --link work=dashboard:dash-0001 \
  --body 'dash-0001 is approved on Dashboard main.'
ck status dashboard --format markdown
```

`check` reports `"ok": true`. The status report lists `dash-0001` under Outstanding as approved.
The work file supplies the approved scope and owner. The message tells the builder it is ready
to start.

### Builder: claim the item and prepare the change

Read the assignment and set `assignment_id` to its message ID. Start the exact item, close the
assignment message, then make the change on a branch.

```sh
ck msg inbox
ck work start dashboard:dash-0001
ck msg close "${assignment_id:?}" --work dashboard:dash-0001
cd "$app"
git switch -c demo/dash-0001
printf '\nOpen the Dashboard URL provided by your workspace operator.\n' >> README.md
git add README.md
git commit -m 'Document how to open Dashboard'
candidate=$(git rev-parse HEAD)
git show "$candidate:README.md" |
  grep -Fx 'Open the Dashboard URL provided by your workspace operator.'
ck work commit dashboard:dash-0001 "$candidate"
ck work ready dashboard:dash-0001
ck msg send --to dashboard/planner --link work=dashboard:dash-0001 --link "commit=$candidate" \
  --body 'Dashboard README change is ready for review.'
```

`work commit` records the candidate as the `implemented` stage. The store records the item as
ready. The planner still needs to review and integrate the candidate.

### Planner: review and publish the exact change

Read the handoff, set `review_id` to its message ID, and set `candidate` to the commit in its
link. Review the diff before fast-forwarding and publishing it. Close the handoff when that work
is complete.

```sh
ck msg inbox
cd "$app"
git diff main..."$candidate" -- README.md
git switch main
git merge --ff-only "$candidate"
git push origin main
ck msg close "${review_id:?}" --work dashboard:dash-0001
```

### Builder: verify the published revision and close the item

Set `candidate` to the same revision and confirm it is the integrated and published head. Record
that SHA as the merge, then close the item with `work verify`.

```sh
cd "$app"
git fetch origin main
test "$(git rev-parse main)" = "$candidate"
test "$(git rev-parse origin/main)" = "$candidate"
ck work commit dashboard:dash-0001 "$candidate" --stage merged
ck work verify dashboard:dash-0001
ck work show dashboard:dash-0001
ck status dashboard --format markdown
```

`work verify` checks that the merge is on the default branch, records it as `verified` and,
because the item declares `shipment: source`, confirms that the remote default branch contains it
before recording the item done. `work show` reports the finished store record. In the status
report, the Dashboard **Done** section contains a line like this, with the actual abbreviated
landing SHA in place of `SHA`:

```text
- dash-0001: Document how to open Dashboard (done; landed SHA; source published and verified)
```

You can inspect either view again without changing the inbox or work state.
