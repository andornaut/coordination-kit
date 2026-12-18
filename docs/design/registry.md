# Registry

The [registry](../reference/registry.md) records each role's ownership and conversation ID per
harness, keyed by the role's address. Configuration and events name roles, never conversation IDs,
so a rebind or handoff changes no other record. Each send resolves the recipient's binding from the
current registry, so a change applies to the next send, and an unbound role is reported, never
taken as clearance.

`join` is the one way a session binds itself. A Claude
`/clear` gives the session a new conversation ID; `join` rebinds the role only when the transcript
proves the lineage from exactly one role's binding (see
[rebind after /clear](../reference/store.md#rebind-after-clear)). A handoff moves roles between
harnesses: the target sessions join while the roles are held, and `handoff complete` switches the
effective harness. `role list` and `role check` read the registry and send nothing.

A role's worktree is derived, not recorded: a stored path could only be set once, by the first
`join`, and drifted from the layout the setup tools create; a derived one needs no command to
change it. The app directory in the path keeps the worktrees of apps sharing one repository apart,
so the name needs only the role. `default` is reserved so a named role never collides with a
single-role app's one role. See [role worktrees](../reference/configuration.md#role-worktrees).

Reference: [registry](../reference/registry.md).

## Work items

| ID      | Title                                              | Link                                                                                       |
| ------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| ck-0043 | Rebind a Claude role after /clear in session start | [ck-0043.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0043.md) |
