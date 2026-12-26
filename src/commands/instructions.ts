// `instructions list` and `instructions show NAME`: the texts that tell an agent how to work. They
// read nothing, so they answer in any directory and for any caller.
import type { Handler } from "../core/cli/io.ts";
import { textOf } from "../core/cli/text.ts";
import { REVIEW_INSTRUCTIONS } from "../work/reviewInstructions.ts";
import { verbFamily, wellFormed } from "./args.ts";
import { STATUS_INSTRUCTIONS } from "./statusInstructions.ts";
import { WORK_INSTRUCTIONS } from "./workInstructions.ts";

/** Each text by its name, with the line that `instructions list` prints. */
const INSTRUCTIONS = {
  review: { summary: "how to review a change", text: REVIEW_INSTRUCTIONS },
  status: { summary: "how to report the status to the user", text: STATUS_INSTRUCTIONS },
  work: { summary: "the rules for work in a role", text: WORK_INSTRUCTIONS },
} as const;

type Name = keyof typeof INSTRUCTIONS;
const NAMES: readonly Name[] = ["work", "status", "review"];

const verb = verbFamily(() => null);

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
  (_context, _values, [name]) => {
    const found = wellFormed(
      "NAME",
      name!,
      (value) => (NAMES as readonly string[]).includes(value),
      "work, status or review",
    ) as Name;
    return { instructions: INSTRUCTIONS[found].text, schema: 1 };
  },
  ({ instructions }) => instructions,
  ["NAME"],
);
