// What the caller can do about a refusal code whose error carries no reason of its own. `fail`
// prints it with the code; a code that is not here prints alone.
export const REASONS: Readonly<Record<string, string>> = {
  "ai-review-empty-candidate": "the worktree has no commit beyond the default branch to review",
  "body-encoding-invalid": "the body is not valid UTF-8",
  "body-secret": "the text has the shape of a secret; leave the value out",
  "body-too-large": "the body is over 1 MiB",
  "caller-ambiguous": "the environment has the session variables of two harnesses; unset one",
  "config-conflict": "coordination-kit.json changed during the command; run it again",
  "empty-body": "the body is empty",
  "forge-cli-unavailable": "install gh, the GitHub CLI, or put it on PATH",
  "id-conflict": "the ID already names a question with other content",
  "init-options-unsupported":
    "this root has several projects; give the options with one PATH, or run init without them",
  "instructions-not-ignored":
    "a .gitignore rule such as !/AGENTS.md overrides .git/info/exclude; remove the rule",
  "journal-busy": "another process is writing to the store; run the command again",
  "move-same-workspace": "the projects are already in this workspace",
  "name-reserved": "coordination-kit/operator and coordination-kit/watchdog are reserved",
  "options-invalid": "give 1 to 8 options, each one line of at most 200 characters",
  "owner-mismatch":
    "it belongs to another role; a session of that role or the operator may do this",
  "owner-unresolved": "the role in the work file is not a role of the item's project",
  "parent-conflict": "the item already started with another parent or without one",
  "parent-invalid": "an item cannot be its own parent",
  "parent-missing": "the parent has no work file on its project's default branch",
  "project-owner-unconfigured": "--role must name a role of the item's project",
  "project-unavailable": "the project's directory is missing or outside its checkout",
  "question-closed": "the question is already answered or cancelled",
  "reason-invalid":
    "the reason must be one line, at most 1000 characters for a question and 2000 for a work item",
  "recipient-mismatch":
    "the message is to another role; a session of that role or the operator may do this",
  "registry-conflict": "the registry changed during the command; run it again",
  "registry-without-config":
    "the folder has a registry in .coordination-kit but no coordination-kit.json; " +
    "restore coordination-kit.json, or move .coordination-kit away to start anew",
  "remote-missing": "add a Git remote to the project's checkout",
  "root-project-protected": "the project at the root cannot be removed",
  "session-required": "run the command in an agent session; a plain shell is the operator",
  "state-dir-tracked": "remove .coordination-kit/ from Git: git rm -r --cached .coordination-kit",
  "state-not-ignored": "add /.coordination-kit/ to .gitignore",
  "successor-missing":
    "name the item in supersedes of its successor's work file on the default branch",
  "text-invalid": "the answer must be one line of at most 1000 characters",
  "text-not-public":
    "the text goes into a public work file; leave out home paths, UUIDs and host names",
  "text-secret": "the text has the shape of a secret; leave the value out",
  "title-invalid":
    "a question title is at most 4096 bytes of UTF-8 without carriage returns; " +
    "a work item title is one line of at most 2000 characters",
  "work-blocked": "the item is blocked; clear it first: work unblock",
  "work-checkout-unavailable": "run the command in the item's Git worktree",
  "work-finished": "the item is already closed",
  "work-mismatch": "the question names another work item",
  "work-not-open": "the item is closed, or has no work file on the default branch",
  "work-not-started": "take the item first: work take",
  "work-project-mismatch": "the item must be of the project whose role asks",
  "work-project-required": "name the project: the working directory belongs to none",
};
