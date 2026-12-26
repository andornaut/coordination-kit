# Work protocol

Work uses [tracked work files](../reference/work-files.md) and
[store records](../reference/store.md) for scope, ownership and evidence. A work item belongs to
a project and is named `PROJECT:WORK_ID`. An item is described by its work file on the project's
[default branch](../reference/configuration.md#remote-and-default-branch), which `work new` writes
and the owner commits; the file's status records its approval, and starting it approves it.

An item is done when it is released: the commit that set its work file to `done` is on the
remote's default branch and every [CI](../reference/configuration.md#ci) run the forge reports on
it passed. `work close` checks that and records the commit on the close; nothing records stages
or shipment by hand, and `work list` reads the work files and those records without walking Git
history. Deployment and acceptance follow under the project's own process.

Items land through the forge or a fast-forward push of the default branch, by the project's own
procedure, so no merge setting or check list is configured. Coordination Kit records the candidate
with `work ready` and observes the landing with `work close`.

The optional [review stage](../reference/configuration.md#review) in `coordination-kit.json` runs
AI review before ready. An item's AI override affects only that stage.

AI review applies to one Git revision. A fix creates a new revision and the implementer submits it
for the next round. Each reviewer runs only on the harnesses its `model` object names, so a
review's reviewer set and its result belong to one harness. The reviewer's instructions, the
kit's own or a file in the checkout, define the blocking standard. Advisory findings and provider
failures have distinct outcomes, and the round limit bounds the review and repair cycle.

## One kind per item

Every item is a work-file item. A store-only item would have no file to review, link or carry
history, and would need its own lifecycle verbs, so `work new` writes the work file and the store
records only progress, as `work.*` events.
