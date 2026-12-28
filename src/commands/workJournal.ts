// `work sync [PROJECT]`: the project's work journal, shared on its journal branch of the project's
// checkout. PROJECT defaults to the project holding the working directory, else the only project.
import { syncProblems, syncProject } from "../work/journalSync.ts";
import { ITEM_ID, selectProject } from "../work/projects.ts";
import type { Resolution } from "../work/sync.ts";
import { Usage, type Values, verbFamily } from "./args.ts";
import { endingItems } from "./launch/itemEnd.ts";
import { WORK_SYNC_OPTIONS } from "./work.ts";
import { workContext } from "./workContext.ts";
import { syncText } from "./workText.ts";

const journal = verbFamily((io, root) => ({ context: workContext(io, root), io }));

/** `--resolve ID=local|published`, repeatable: how to settle each conflicting item. */
function resolutions(values: Values): Map<string, Resolution> {
  const resolve = new Map<string, Resolution>();
  for (const value of (values.resolve as string[] | undefined) ?? []) {
    const match = /^([^=]+)=(local|published)$/.exec(value);
    if (match === null || !ITEM_ID.test(match[1]!)) {
      throw new Usage("--resolve takes ID=local or ID=published");
    }
    if (resolve.has(match[1]!)) {
      throw new Usage("--resolve names an item more than once");
    }
    resolve.set(match[1]!, match[2] as Resolution);
  }
  return resolve;
}

export const workSync = journal(
  "work sync",
  WORK_SYNC_OPTIONS,
  ({ context, io }, values, [name]) =>
    endingItems(io, context, {}, async () =>
      syncProject(
        context,
        selectProject(context.git, context.projects, context.cwd, name),
        resolutions(values),
      ),
    ),
  syncText,
  ["[PROJECT]"],
  (result) => (syncProblems(result) ? "problems" : undefined),
);
