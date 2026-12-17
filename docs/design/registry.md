# Registry

The [registry](../reference/registry.md) records each role's ownership and conversation ID per
harness, keyed by the role's address. Every writer holds `registry.lock`, rejects a changed
revision and writes durably. Each send resolves the recipient's effective harness, then that
harness's conversation ID, and caches nothing. A missing ID is `recipient-unbound`, never
clearance.

`join` is the one way a session binds: it binds an unbound role to the calling session, which also
sets the role's harness, or resumes the session's existing binding. A Claude `/clear` gives the
session a new conversation ID; `join` rebinds the role when the caller's transcript header proves
a `clear` derivation from exactly one role's current Claude binding, the role is neither held nor
in an open handoff, and the revision is unchanged since the read. A handoff moves roles between
harnesses: the target sessions join while the roles are held, and `handoff complete` switches the
effective harness. `role list` and `role check` read the registry and send nothing.

A role's worktree is derived, not recorded: `<app dir>/.worktrees/<role>`, with `default` for a
single-role app. A stored path could only be set once, by the first `join`, and drifted from the
layout the setup tools create; a derived one needs no command to change it. The app directory in
the path keeps the worktrees of apps sharing one repository apart, so the name needs only the
role. `default` is reserved so a named role never collides with a single-role app's one role. Coordination Kit does not create
worktrees: until one exists, skill sync and wakes use the app's directory and `role check`
reports `worktree-missing`.

Reference: [registry](../reference/registry.md).

## Work items

| ID      | Title                                              | Link                                                                                       |
| ------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| ck-0043 | Rebind a Claude role after /clear in session start | [ck-0043.md](https://github.com/andornaut/coordination-kit/blob/main/docs/work/ck-0043.md) |
