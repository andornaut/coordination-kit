# Work protocol

Work uses [tracked work files](../reference/work-files.md) and
[store records](../reference/store.md) for scope, ownership and evidence. A work item belongs to
an app and is named `APP:WORK_ID`. An item is either proposed in the store and later written to a
work file, or described by its work file on the app's `main`; one `work` family of verbs covers
both. Starting a proposed item approves it. `work verify` closes an item after observing its merge
on `main` and the success of every CI run on it.

The [review stages](../reference/configuration.md#review) in `coordination-kit.json` put AI review
before ready and optional PR review after ready. The forge comes from the checkout's remote URL
and controls PR approvals. An item's AI override affects only the AI stage. Each merge setting
sits with what uses it: GitHub's merge method on the PR stage, which alone merges a pull request.
Every landing waits for all [CI](../reference/configuration.md#ci) runs the forge reports on the
commit, so no check list is configured.

AI review applies to one Git revision. A fix creates a new revision and the implementer submits it
for the next round. Each reviewer runs only on the harnesses its `model` object names, so a
review's reviewer set and its result belong to one harness. The reviewer skill, a global skill's
slug or a path in the checkout, defines the blocking standard. Advisory findings and provider failures have distinct outcomes, and
the round limit bounds the review and repair cycle.

## One kind per item

An item has one kind at a time, decided on each command from the store and `main`:

- Without a store proposal, it is a work-file item.
- A proposal with a recorded candidate (`ready`, `merged` or `landed`) is a proposed item. Its
  candidate carries its work file to `main`, so the file landing there mid-flow leaves `merge`
  and `verify` on the proposal's path.
- Any other proposal whose work file on `main` has front matter with the item's `id` is a
  work-file item, whatever its state, declined and cancelled included. The file is
  authoritative and its own status decides what the item may do: the work-file verbs apply,
  `work show`, `work list` and `status` report the item as a file, and `work show` keeps the
  proposal's record as `proposal`. The proposal-only verbs (`pr`, `merge` and
  `replace-dependency`) refuse it with `work-file-authoritative`, and the candidate options of
  `ready`, `ai-review` and `verify` are usage errors. A proposal that depends on it reads its work
  record.
- Any other proposal is a proposed item.

A proposal's work file uses the standard [work-file form](../reference/work-files.md#work-item-structure);
[proposed items](../reference/work-files.md#proposed-items) describes what `work file --write`
writes and what `work ready` accepts. The store keeps the approved scope; the file is the worker's
record of it.

`work propose` refuses an ID whose work file is on `main` with `work-file-exists`.

Nothing is rewritten when an item changes kind: its `project-task.*` events replay as before,
and its progress continues as `work.*` events. `work ready` needs a `work start` of the
work-file item, since a proposal's start is not a work record.

## Work items

| ID      | Title                                                                     | Link                                                                                       |
| ------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| ck-0002 | Add a self-enrollment command                                             | [ck-0002.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0002.md) |
| ck-0003 | Add protocol-mode message and work shortcuts                              | [ck-0003.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0003.md) |
| ck-0007 | Add path and commit fields to work plan artifacts                         | [ck-0007.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0007.md) |
| ck-0008 | Remove ledger writer contention                                           | [ck-0008.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0008.md) |
| ck-0013 | Stop restated intake from appearing as new references                     | [ck-0013.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0013.md) |
| ck-0014 | Report closed historical work as done                                     | [ck-0014.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0014.md) |
| ck-0015 | Report the cause of failed protocol commands                              | [ck-0015.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0015.md) |
| ck-0046 | Finish work items that were superseded or cancelled                       | [ck-0046.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0046.md) |
| ck-0055 | Report unavailable scopes and correct command help                        | [ck-0055.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0055.md) |
| ck-0056 | Apply approved repository review follow-ups                               | [ck-0056.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0056.md) |
| ck-0063 | Support standalone project tasks and merge review                         | [ck-0063.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0063.md) |
| ck-0064 | Correct standalone merge proof and workspace selection                    | [ck-0064.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0064.md) |
| ck-0065 | Recover standalone tasks after review policy changes                      | [ck-0065.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0065.md) |
| ck-0066 | Close standalone tasks and replace cancelled dependencies                 | [ck-0066.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0066.md) |
| ck-0067 | Audit current documentation and plan reviewable compaction                | [ck-0067.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0067.md) |
| ck-0087 | Let a verified worker start its parent's approved work                    | [ck-0087.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0087.md) |
| ck-0127 | Close work when it ships                                                  | [ck-0127.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0127.md) |
| ck-0166 | Record reviewed historical shipment                                       | [ck-0166.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0166.md) |
| ck-0167 | Check shipment evidence before closing work                               | [ck-0167.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0167.md) |
| ck-0169 | Simplify status collection and shipment checks                            | [ck-0169.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0169.md) |
| ck-0170 | Isolate shipment evidence matching from status assembly                   | [ck-0170.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0170.md) |
| ck-0182 | Add bounded AI review to work items                                       | [ck-0182.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0182.md) |
| ck-0183 | Support external installs for standalone work                             | [ck-0183.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0183.md) |
| ck-0190 | Use one work file format for proposals                                    | [ck-0190.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0190.md) |
| ck-0193 | Group merge settings with what uses them                                  | [ck-0193.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0193.md) |
| ck-0196 | Run each AI reviewer only on the harnesses its model names                | [ck-0196.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0196.md) |
| ck-0197 | Refuse the string form of a reviewer model                                | [ck-0197.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0197.md) |
| ck-0199 | Review work files on the app's default branch and report work-file errors | [ck-0199.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0199.md) |
| ck-0213 | Wait for every CI run and read reviewer skills by slug                    | [ck-0213.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0213.md) |
