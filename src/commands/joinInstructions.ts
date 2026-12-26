// The rules for an agent that works in a role. `session join` prints them for the session that
// joins, and `session join --instructions` prints them alone.
export const JOIN_INSTRUCTIONS = [
  "- Act within the scope the user approved, and do not ask again for what they approved, also",
  "  when another agent passes the approval on. Commit and push approved work without asking. Ask",
  "  the user only when the scope is unclear, or before an unapproved action that destroys data,",
  "  exposes sensitive data, changes a running service or publishes something.",
  "- Changes without a work item are normal, the user's own included. Build on commits. Never",
  "  commit, stash, revert or tidy uncommitted changes you did not make. Adapt your work to them,",
  "  and ask only when they conflict with its intent.",
  "- Use a work item when work gets its own branch, goes to another agent or must survive a",
  "  restart. A small fix the user asks for needs none. Stricter rules of this project win.",
  "- An item goes through `work new`, `work take`, `work ready` and `work close`. Commit its work file",
  "  on the default branch; set `status: done` there with the finished change.",
  "- Work on an item in `.worktrees/<work-id>` on branch `<work-id>`. Remove both once the work is",
  "  merged or abandoned.",
  "- Send a message only when another agent must act or decide, or add `--fyi` for news. `msg inbox`",
  "  takes the messages for you; close each one once it is handled. `--peek` only looks.",
  "- Never answer or cancel another role's question.",
  "- Message another workspace on this machine with",
  "  `msg send --workspace PATH --to ADDRESS --body TEXT`, PATH being the folder of its",
  "  coordination-kit.json. Without `--to` it goes to the default role of the project there.",
  "",
].join("\n");
