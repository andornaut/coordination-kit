# Registry

The [registry](../reference/registry.md) records each role's ownership, worktree and conversation
ID per harness, keyed by the role's address. Every writer holds `registry.lock`, rejects a changed
revision and writes durably. Each send resolves the recipient's effective harness, then that
harness's conversation ID, and caches nothing. A missing ID is `recipient-unbound`, never
clearance.

`join` is the one way a session binds: it binds an unbound role to the calling session, which also
sets the role's harness, or resumes the session's existing binding. The `join` that adds a role to
the registry records its worktree, the checkout where `join` syncs skills and that `role list`
reports: the session's linked worktree of the app's repository, else the app's path. Later binds
keep it. A Claude `/clear` gives the
session a new conversation ID; `join` rebinds the role when the caller's transcript header proves
a `clear` derivation from exactly one role's current Claude binding, the role is neither held nor
in an open handoff, and the revision is unchanged since the read. A handoff moves roles between
harnesses: the target sessions join while the roles are held, and `handoff complete` switches the
effective harness. `role list` and `role check` read the registry and send nothing.

Reference: [registry](../reference/registry.md).

## Work items

| ID      | Title                                              | Link                                                                                       |
| ------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| ck-0043 | Rebind a Claude role after /clear in session start | [ck-0043.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0043.md) |
