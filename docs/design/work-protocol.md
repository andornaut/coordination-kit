# Work protocol

A work item belongs to a project and has a reference such as `PROJECT:WORK_ID`.
Its [work file](../reference/work-files.md) in Git records scope, ownership and evidence.
[Store records](../reference/store.md#work-records) track progress.

The owner commits the file that `work new` writes. Approval sets `status: approved` and `approved`
in the file, or `work take` approves a proposed item without editing it.

- Normally the owner commits the request on the project's
  [default branch](../reference/configuration.md#remote-and-default-branch).
- A protected branch can require a [pull request](../reference/work-files.md#pull-requests)
  even for the initial work file. The item then starts on its own branch. The agent runs the commands
  printed by `work take`, and a person merges. The kit writes nothing to GitHub.

[`work close`](../reference/commands.md#work-close) verifies release and records the commit.
It checks the completed work file on the default branch, the push if there's a remote, and
[CI](../reference/configuration.md#ci) if the remote is on GitHub. The project handles deployment and acceptance.

A squash or rebase can erase the source branch from Git history. GitHub can take time to link a
commit to its pull request. To verify a merge immediately, the kit gets the branch's merged pull
requests from GitHub and checks local Git history to see which merge introduced the `done` commit.

For a required [review](../reference/work-files.md#reviews), the kit compares file contents so that a
squash or rebase can preserve a pass. The released commit is the first one at or after `done` with the
reviewed content. A later fix can therefore change which commit the kit checks and records.

## One way to create an item

Only `work new` creates new items through the CLI. The store records progress as `work.*` events.
If the work file disappears, `work show` and `work history` can still read the record, including older
store-only records. For configured projects, `work list` keeps the item unless
a summary covers it.
