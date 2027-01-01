// The rules for an agent that works in a role. `session join` prints them for the session that
// joins, after what only that session needs, and `instructions show work` prints them alone.
import { parseAddress } from "../core/address.ts";
import { command } from "../core/cli/command.ts";
import { projectInstructions, roleInstructions } from "../core/configuration/instructions.ts";
import type { Layout } from "../core/configuration/layout.ts";

export const WORK_INSTRUCTIONS = [
  "- A session joins its role once, and stays joined when it restarts, resumes or compacts its",
  "  context. After a compaction, read these rules again with `instructions show work`.",
  "- Act within the scope the user approved, and do not ask again for what they approved, also",
  "  when another agent passes the approval on. Commit and push approved work without asking. Ask",
  "  the user only when the scope is unclear, or before an unapproved action that destroys data,",
  "  exposes sensitive data, changes a running service or publishes something. Record each question",
  "  with `question open` and the user's answer with `question answer`, with `--text-file` when the",
  "  user's exact words contain quotes.",
  "- Changes without a work item are normal, the user's own included. Build on commits. Never",
  "  commit, stash, revert or tidy uncommitted changes you did not make. Adapt your work to them,",
  "  and ask only when they conflict with its intent.",
  "- Use a work item when work gets its own branch, goes to another agent or must survive a",
  "  restart. A small fix the user asks for needs none. Stricter rules of this project win.",
  "- An item goes through `work new`, `work take` and `work close`. Commit its work file",
  "  on the branch that `work new` prints; set `status: done` in it with the finished change.",
  "  `work list PROJECT` lists the open items of a project.",
  "- When an item must reach the default branch through a pull request, add `--pr` to `work new`. Its",
  "  work file is then in the item's own worktree, on its branch: push nothing of the item",
  "  to the default branch. `work take` prints the commands that open the draft and mark it ready; run them",
  "  without asking. Never merge it: a person does, and `work close` refuses before that.",
  "- When the user wants to approve how an item is done, add `--plan` to `work new`: `work take` then",
  "  prints the steps before the building. Record a small deviation from an approved plan in Decisions,",
  "  and ask again before you change the approach.",
  "- When the user wants a review of an item, add `--review` to `work new`. `work take` says when an item",
  "  needs a review. Before you land such an item, commit it on its branch and run `work review ID` in the",
  "  background, since it takes minutes. Fix its blocking findings and run it again until it passes;",
  "  `work close` refuses without it. Only the user may close work without its review. Land an item whole,",
  "  once its review passed: a part that must land earlier is an item of its own.",
  "- Work on an item in `.worktrees/<work-id>` on branch `<work-id>`. Remove both once the work is",
  "  merged or abandoned.",
  "- Message another agent, by any means, only when it must act or decide, or when its work would go",
  "  wrong without knowing; add `--fyi` when it needs no action. Send no progress, thanks or",
  "  confirmations: `status` and the work files show them.",
  "- `msg list` takes the messages for you; close each one once it is handled. `--peek` only looks.",
  "- Never answer or cancel another role's question.",
  "- Run a one-off task in another harness with `session start ADDRESS --harness H --task TEXT`, never",
  "  through that harness's own command, such as `codex exec`: its session then shows in the harness's",
  "  app, and closing the task ends it. `--work ITEM` instead of `--task` gives it an existing work item.",
  "- `msg send --to` also reaches the projects of the other workspaces on this machine.",
  "",
].join("\n");

/**
 * The rules for a session that joined `address`, and for an agent that knows nothing of the kit yet:
 * the command, whose prefix `entry` and the root give, and the files of its project and role.
 */
export function joinInstructions(
  entry: string | undefined,
  { config, root }: Pick<Layout, "config" | "root">,
  address: string,
): string {
  const { project } = parseAddress(address);
  const files = [
    projectInstructions(root, config, project),
    roleInstructions(root, config, address),
  ].filter((path) => path !== null);
  return [
    "- Coordination Kit connects the agent sessions of this workspace through messages, questions and",
    `  work items. Run each of its commands as \`${command(entry, root, "COMMAND")}\`,`,
    "  also from linked worktrees. `help` lists them.",
    ...(files.length === 0
      ? []
      : [
          "- Read the instructions of your project and role now, and again after a compaction:",
          ...files.map((path) => `  ${path}`),
        ]),
    WORK_INSTRUCTIONS,
  ].join("\n");
}
