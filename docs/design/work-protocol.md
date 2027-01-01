# Work protocol

Work uses [tracked work files](../reference/work-files.md) and
[store records](../reference/store.md) for scope, ownership and evidence. A work item belongs to
a project and is named `PROJECT:WORK_ID`. A new item starts with its work file on the project's
[default branch](../reference/configuration.md#remote-and-default-branch), which `work new` writes
and the owner commits. Approval sets `status: approved` and `approved` there, or `work take` approves a
proposed item without editing the file.

An item is done when it is released: with a remote, the commit that set its work file to `done` is on
the remote's default branch, and every [CI](../reference/configuration.md#ci) run in the deciding
result passed. When that commit has no runs, or failed or cancelled ones, the first later commit that
passed decides. Without one, a commit with no runs can pass after the forge's
settling wait. `work close` checks that and records the commit on the close; nothing records stages
or shipment by hand, and `work list` reads the work files and those records. It reads Git history only for an open item whose
needed review passed, to tell whether the pass still covers its branch. Deployment and acceptance follow under the project's own process.

An item that needs a [review](../reference/work-files.md#reviews) closes only after a pass that covers the released change. It compares the content of the changed files, not commits, because a rebase or squash after the review keeps it.
The first commit with that content, which a later fix can move past the one that set `done`, is checked and recorded.

An item that needs a [pull request](../reference/work-files.md#pull-requests) has its work file on its own branch until the merge, because a
protected default branch refuses a push of the file as of any other. `work close` asks GitHub for the merged pull requests of
the branch, as a squash and a rebase leave no trace of it in Git. Local Git then tells whether one of them brought the commit that set the item to `done`, because
GitHub links a commit to its pull request only some time after the merge. Nothing of the kit writes to
GitHub: the agent runs the commands that `work take` prints, and a person merges.

Items land through the forge or a fast-forward push of the default branch, by the project's own
procedure, so no merge setting or check list is configured. Coordination Kit
observes the landing with `work close`.

## One way to create an item

Nothing creates a store-only item: `work new` writes the work file, and the store records only
progress, as `work.*` events. `work show` and `work history` still read a record whose work file is
absent, including an older store-only record; for a configured project, `work list` keeps it unless
a summary covers it.
