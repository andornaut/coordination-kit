# Registry

The [registry](../reference/registry.md) records each role's ownership and conversation ID per
harness, keyed by the role's address. Configuration and events name roles, never conversation IDs,
so a rebind or handoff changes no other record. Each send resolves the recipient's binding from the
current registry, so a change applies to the next send, and an unbound role is reported, never
taken as clearance.

`role join` is the one way a session binds itself. A Claude
`/clear` gives the session a new conversation ID; `role join` rebinds the role only when the transcript
proves the lineage from exactly one role's binding (see
[rebind after /clear](../reference/store.md#rebind-after-clear)). A handoff moves roles between
harnesses: the target sessions run `role join` while the roles are held, and `handoff complete` switches the
effective harness. `role list` and `role check` read the registry and send nothing.

Every role works in its app's primary checkout on the default branch, and changes are made in a
worker worktree per work item, so a role has no directory of its own to record. Its working
directory is derived from the app's `path`, which needs no command to change and cannot drift from
the layout. See [role directories](../reference/configuration.md#role-directories).

Reference: [registry](../reference/registry.md).

## Work items

| ID      | Title                                                                     | Link                                                                                       |
| ------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| ck-0043 | Rebind a Claude role after /clear in session start                        | [ck-0043.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0043.md) |
| ck-0207 | Run every role in its app's primary checkout                              | [ck-0207.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0207.md) |
| ck-0211 | Rewrite renamed records and migrate configuration for Coordination Kit 21 | [ck-0211.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0211.md) |
| ck-0216 | Remove the renamed key and migrate                                        | [ck-0216.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0216.md) |
