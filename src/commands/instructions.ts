// `instructions list` and `instructions show NAME`: the texts that tell an agent how to work. They
// answer in any directory and for any caller. Only `work` reads something: whether the project of the
// working directory needs reviews.
import type { Handler, Io } from "../core/cli/io.ts";
import { textOf } from "../core/cli/text.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { localGit } from "../core/git.ts";
import { listProjects, projectAt } from "../work/projects.ts";
import { REVIEW_INSTRUCTIONS } from "../work/reviewInstructions.ts";
import { verbFamily, wellFormed } from "./args.ts";
import { SETUP_INSTRUCTIONS } from "./setupInstructions.ts";
import { STATUS_INSTRUCTIONS } from "./statusInstructions.ts";
import { USE_INSTRUCTIONS } from "./useInstructions.ts";
import { REVIEW_RULE, WORK_INSTRUCTIONS } from "./workInstructions.ts";

/** Each text by its name, with the line that `instructions list` prints. */
const INSTRUCTIONS = {
  review: { summary: "how to review a change", text: REVIEW_INSTRUCTIONS },
  setup: {
    summary: "how to set up the kit, add to a workspace and upgrade the kit",
    text: SETUP_INSTRUCTIONS,
  },
  status: { summary: "how to report the status to the user", text: STATUS_INSTRUCTIONS },
  use: { summary: "how to use the kit without a role", text: USE_INSTRUCTIONS },
  work: { summary: "the rules for work in a role", text: WORK_INSTRUCTIONS },
} as const;

type Name = keyof typeof INSTRUCTIONS;
export const NAMES: readonly Name[] = ["use", "setup", "work", "status", "review"];

const verb = verbFamily((io, root) => ({ io, root }));

/** Whether the project of the working directory sets `review`; false where there is none. */
function needsReview({ io, root }: { readonly io: Io; readonly root: string }): boolean {
  try {
    const layout = loadLayout(root);
    const git = localGit(io.env);
    const project = projectAt(git, listProjects(git, layout), io.cwd);
    return project !== undefined && layout.config.projects[project.id]?.review !== undefined;
  } catch {
    return false;
  }
}

export const instructionsList: Handler = verb(
  "instructions list",
  {},
  () => ({
    instructions: NAMES.map((name) => ({ name, summary: INSTRUCTIONS[name].summary })),
    schema: 1,
  }),
  ({ instructions }) => textOf(instructions.map(({ name, summary }) => `${name}: ${summary}`)),
);

export const instructionsShow: Handler = verb(
  "instructions show",
  {},
  (context, _values, [name]) => {
    const found = wellFormed(
      "NAME",
      name!,
      (value) => (NAMES as readonly string[]).includes(value),
      "use, setup, work, status or review",
    ) as Name;
    const extra = found === "work" && needsReview(context) ? REVIEW_RULE : "";
    return { instructions: INSTRUCTIONS[found].text + extra, schema: 1 };
  },
  ({ instructions }) => instructions,
  ["NAME"],
);
