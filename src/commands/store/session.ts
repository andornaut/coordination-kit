// `crew join`, `crew leave`, `session rebind` and `session end`. A refusal prints one stderr line
// and exits 3, a transient failure exits 1 and a usage error
// exits 2.
import { readFileSync } from "node:fs";

import type { Handler, Io } from "../../core/cli/io.ts";
import { VERSION } from "../../core/cli/version.ts";
import { systemGit } from "../../core/git.ts";
import { HARNESSES } from "../../registry/schema.ts";
import { storeSessionRebind } from "../../store/sessions/rebind.ts";
import {
  type JoinOutput,
  storeJoin,
  storeLeave,
  storeMistralEnd,
  storeMistralJoin,
  storeRecordJoin,
} from "../../store/sessions/service.ts";
import { conversationId, required, text, Usage, verbFamily, wellFormed } from "../args.ts";
import { endText, joinText, leaveText, rebindText } from "../crewText.ts";
import { type InstructionsRefresh, refreshInstructions } from "../project/instructions.ts";
import { storeContext, storeVerb } from "./context.ts";

export const JOIN_OPTIONS = {
  conversation: { type: "string" },
  harness: { type: "string" },
  "mistral-hook": { type: "boolean" },
} as const;
export const REBIND_OPTIONS = { from: { type: "string" }, to: { type: "string" } } as const;

const joinVerb = verbFamily((io: Io, root: string) => ({
  ...storeContext(io, root),
  io,
}));

/**
 * `crew join [CREW]` adds the calling session to a crew or resumes its membership; a plain shell is
 * `session-required`. `crew join CREW --harness HARNESS --conversation ID` does the same for another
 * session.
 */
export const crewJoin: Handler = joinVerb(
  "crew join",
  JOIN_OPTIONS,
  async (
    context,
    values,
    [address],
  ): Promise<JoinOutput & { instructions?: InstructionsRefresh[] }> => {
    const mistralHook = values["mistral-hook"] === true;
    const harness = text(values, "harness");
    const conversation = text(values, "conversation");
    if ((harness === undefined) !== (conversation === undefined)) {
      throw new Usage("--harness and --conversation go together");
    }
    if (mistralHook && (address === undefined || harness !== undefined)) {
      throw new Usage("--mistral-hook needs CREW without other options");
    }
    if (harness !== undefined) {
      if (address === undefined) {
        throw new Usage("CREW is required with --harness");
      }
      return storeRecordJoin(context, {
        address,
        conversation: conversationId("--conversation", conversation!),
        harness: wellFormed(
          "--harness",
          harness,
          (name) => (HARNESSES as readonly string[]).includes(name),
          HARNESSES.join(", "),
        ),
        version: VERSION,
      });
    }
    // The managed instructions refresh before the join writes.
    const refreshed: { value?: InstructionsRefresh[] } = {};
    const request = {
      prepare: (crew: string) => {
        refreshed.value = refreshInstructions(
          systemGit(context.env),
          context.io.entry,
          context.layout,
          crew,
        );
      },
      version: VERSION,
      ...(address === undefined ? {} : { address }),
    };
    const joined = mistralHook
      ? await storeMistralJoin(context, { ...request, address: address! }, hookInput())
      : await storeJoin(context, request);
    return refreshed.value === undefined ? joined : { ...joined, instructions: refreshed.value };
  },
  joinText,
  ["[CREW]"],
);

/** `crew leave [SESSION]`: remove the calling session or the named one from its crew. */
export const crewLeave: Handler = storeVerb(
  "crew leave",
  {},
  (context, _values, [name]) => storeLeave(context, name === undefined ? {} : { name }),
  leaveText,
  ["[SESSION]"],
);

/** Read native hook JSON. A malformed startup still reaches the marker invalidation path. */
function hookInput(): unknown {
  try {
    return JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return null;
  }
}

/** `session end CREW`: the Mistral end hook. */
export const sessionEnd: Handler = storeVerb(
  "session end",
  {},
  (context, _values, [address]) => storeMistralEnd(context, address!, hookInput()),
  endText,
  ["CREW"],
);

/** `session rebind SESSION`: the exact Codex reset transition, observed by a launcher. */
export const sessionRebind: Handler = storeVerb(
  "session rebind",
  REBIND_OPTIONS,
  (context, values, [name]) =>
    storeSessionRebind(context, {
      from: conversationId("--from", required(values, "from")),
      name: name!,
      to: conversationId("--to", required(values, "to")),
      version: VERSION,
    }),
  rebindText,
  ["SESSION"],
);
