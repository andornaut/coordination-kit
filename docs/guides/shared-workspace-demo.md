# Shared workspace demos

Use the same Dashboard app and two crews throughout. The **planner** records the user's
approval and reviews changes. The **builder** owns the work item and records its progress.
Their addresses are `dashboard/planner` and `dashboard/builder`. Either crew can be filled by a
person working from a Codex or Claude session.

## Demo 1: Set up the workspace and exchange a message

### Operator: create the checkouts

Use a disposable directory and set `kit_archive_url` to the archive URL of the release, verified
as the [README](../../README.md#get-started) shows in step 1. Git needs an author name and email to make
the example commits. The local bare repository gives the demo a place to publish Dashboard
changes, and `set-head` records its default branch, which a checkout whose remote was added after
`git init` lacks
([remote and default branch](../reference/configuration.md#remote-and-default-branch)).

```sh
demo=$(mktemp -d)
workspace="$demo/workspace"
app="$demo/dashboard"
git init -b main "$workspace"
git init -b main "$app"
git init --bare -b main "$demo/published-dashboard.git"
git -C "$app" remote add origin "$demo/published-dashboard.git"
printf '# Dashboard\n' > "$app/README.md"
git -C "$app" add README.md
git -C "$app" commit -m 'Create Dashboard'
git -C "$app" push -u origin main
git -C "$app" remote set-head origin --auto
printf 'Workspace: %s\nDashboard: %s\n' "$workspace" "$app"
```

### Operator: install the kit and configure the crews

The workspace has one app with two crews. `defaultCrew` names the builder as the crew that
`msg send --to dashboard` and `crew join dashboard` use; in `status dashboard` and other
selectors `dashboard` means both crews. The workspace has no app at `.`, so no crew receives
[wake failure reports](../reference/configuration.md#wake-failure-reports). Each declared crew
needs its own [instructions](../reference/configuration.md#instructions) in the default
instructions root, `docs/crews/`.

```sh
cd "$workspace"
npm init -y
npm install --ignore-scripts --save-dev "${kit_archive_url:?}"
printf '/node_modules/\n/.*-kit/\n' > .gitignore
cat > coordination-kit.json <<'JSON'
{
  "schema": 3,
  "apps": {
    "dashboard": {
      "name": "Dashboard",
      "short": "dash",
      "path": "../dashboard",
      "crews": ["planner", "builder"],
      "defaultCrew": "builder"
    }
  }
}
JSON
mkdir -p docs/crews
printf '# Planner\n\nRecords approvals and reviews changes.\n' > docs/crews/planner.md
printf '# Builder\n\nOwns work items and records their progress.\n' > docs/crews/builder.md
git add .gitignore package.json package-lock.json coordination-kit.json docs/crews
git commit -m 'Configure the Dashboard workspace'
npx --no-install coordination-kit init
```

`init` leaves the configuration alone and writes the managed section of the untracked `AGENTS.md`
in the workspace and in the Dashboard checkout, which gives each session its command prefix.

### Participants: join two sessions

Start two agent sessions in the Dashboard checkout. In each participant's shell, set `workspace`
and `app` to the paths printed earlier and define the helper. `ck` always uses the workspace as
its root.

```sh
kit="$workspace/node_modules/@andornaut/coordination-kit/dist/cli.js"
ck() { node "$kit" --root "$workspace" "$@"; }
cd "$app"
```

In the planner session, run `ck crew join dashboard/planner`. In the builder session, run
`ck crew join dashboard/builder`. The first join creates the registry and each adds its session
to its crew. Both crews work in the Dashboard checkout. The replies
name `dashboard/planner` and `dashboard/builder`. `ck crew list` prints both crews with their
sessions.

### Planner sends, builder takes

In the planner session, send a test message.

```sh
ck msg send --to dashboard/builder --body 'Dashboard workspace is ready.'
```

In the builder session, take the inbox and copy the returned message ID to `setup_note_id`. The
read records `taken`. Closing the message records `closed`.

```sh
ck msg inbox
ck msg close "${setup_note_id:?}"
```

The inbox works even if the wake is refused or unavailable. Use the same two sessions for the
next demo.

## Demo 2: Add, deliver and verify a work item

### Planner: add the approved scope

After the user approves the change, add the tracked work file on the app's `main`. The sample
approval below stands for that decision.

```sh
cd "$app"
mkdir -p docs/work
cat > docs/work/dash-0001.md <<'MD'
---
id: dash-0001
title: Document how to open Dashboard
status: approved
approved: user, demo approval
crew: dashboard/builder
---

## Scope

Tell readers where to get the Dashboard URL: the README says to use the URL provided by the
workspace operator.

## Verification

Check that the exact README line is present in the integrated commit.
MD
git add docs/work/dash-0001.md
git commit -m 'Approve Dashboard README work'
ck check dashboard
ck msg send --to dashboard/builder --link work:dashboard:dash-0001 \
  --body 'dash-0001 is approved on Dashboard main.'
ck work list
```

`check` reports no problems. The work list shows `dash-0001` with milestone `approved`.
The work file supplies the approved scope and owner. The message tells the builder it is ready
to start.

### Builder: claim the item and prepare the change

Read the assignment and set `assignment_id` to its message ID. Take the exact item, close the
assignment message, then make the change in a worker worktree
([crew directories](../reference/configuration.md#crew-directories)).

```sh
ck msg inbox
ck work take dashboard:dash-0001
ck msg close "${assignment_id:?}" --work dashboard:dash-0001
cd "$app"
git worktree add -b dash-0001 .worktrees/dash-0001
cd .worktrees/dash-0001
printf '\nOpen the Dashboard URL provided by your workspace operator.\n' >> README.md
sed -i 's/^status: approved$/status: done/' docs/work/dash-0001.md
git add README.md docs/work/dash-0001.md
git commit -m 'Document how to open Dashboard'
candidate=$(git rev-parse HEAD)
git show "$candidate:README.md" |
  grep -Fx 'Open the Dashboard URL provided by your workspace operator.'
ck work ready dashboard:dash-0001 --summary 'Documents where to get the Dashboard URL.' \
  --evidence "commit:$candidate"
ck msg send --to dashboard/planner --link work:dashboard:dash-0001 --link "commit:$candidate" \
  --body 'Dashboard README change is ready for review.'
```

The candidate marks the work file done, so the merge releases the item. The store records the item
as ready. The planner still needs to review and integrate the candidate.

### Planner: review and publish the exact change

Read the review request, set `review_id` to its message ID, and set `candidate` to the commit in its
link. Review the diff before fast-forwarding and publishing it. Close the request when that work
is complete.

```sh
ck msg inbox
cd "$app"
git diff main..."$candidate" -- README.md
git merge --ff-only "$candidate"
git push origin main
ck msg close "${review_id:?}" --work dashboard:dash-0001
```

### Builder: verify the published revision and close the item

Set `candidate` to the same revision and confirm it is the integrated and published head, then
close the item with `work close`.

```sh
cd "$app"
git fetch origin main
test "$(git rev-parse main)" = "$candidate"
test "$(git rev-parse origin/main)" = "$candidate"
ck work close dashboard:dash-0001
ck work show dashboard:dash-0001
ck work list dash-0001
```

`work close` finds the commit that set the work file to `done`, confirms that the remote default
branch contains it, waits for its CI runs (a remote outside GitHub has none) and records the item
done with that commit. `work show` reports `closed as done` and the candidate's commit, and `work list` shows `dash-0001` with milestone `done`.

You can inspect either view again without changing the inbox or work state.
