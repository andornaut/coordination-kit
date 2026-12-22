// `crew join`, `crew leave`, `session rebind` and `session end`. A refusal prints one
// `{"error":CODE}` line on stderr and exits 3, a transient failure exits 1 and a usage error
// exits 2.
import { readFileSync } from "node:fs";

import { parseAddress } from "../../core/address.ts";
import type { Handler, Io } from "../../core/cli/io.ts";
import { VERSION } from "../../core/cli/version.ts";
import { systemGit } from "../../core/git.ts";
import {
  type JoinOutput,
  storeJoin,
  storeLeave,
  storeMistralEnd,
  storeMistralJoin,
  storeRecordJoin,
  storeSessionRebind,
} from "../../store/sessions/service.ts";
import { required, text, Usage, verbFamily } from "../args.ts";
import { endText, joinText, leaveText, rebindText } from "../crewText.ts";
import { type InstructionsRefresh, refreshInstructions } from "../project/instructions.ts";
import { storeContext, storeVerb } from "./context.ts";

export const JOIN_OPTIONS = {
  conversation: { type: "string" },
  "default-crew": { type: "boolean" },
  harness: { type: "string" },
  "mistral-hook": { type: "boolean" },
} as const;
export const LEAVE_OPTIONS = {} as const;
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
    const defaultCrew = values["default-crew"] === true;
    const mistralHook = values["mistral-hook"] === true;
    const harness = text(values, "harness");
    const conversation = text(values, "conversation");
    if ((harness === undefined) !== (conversation === undefined)) {
      throw new Usage("--harness and --conversation go together");
    }
    if (mistralHook && (address === undefined || defaultCrew || harness !== undefined)) {
      throw new Usage("--mistral-hook needs an exact CREW without other options");
    }
    if (address === undefined) {
      if (defaultCrew || harness !== undefined) {
        throw new Usage(`--${defaultCrew ? "default-crew" : "harness"} needs CREW`);
      }
    } else if (defaultCrew && parseAddress(address).crew !== null) {
      throw new Usage("--default-crew needs APP, not APP/CREW");
    }
    if (harness !== undefined) {
      return storeRecordJoin(context, {
        address: address!,
        conversation: conversation!,
        defaultCrew,
        harness,
        version: VERSION,
      });
    }
    // The managed instructions refresh before the join writes.
    const refreshed: { value?: InstructionsRefresh[] } = {};
    const request = {
      ...(defaultCrew ? { defaultCrew } : {}),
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
  "optional",
);

/** `crew leave [SESSION]`: remove the calling session or the named one from its crew. */
export const crewLeave: Handler = storeVerb(
  "crew leave",
  LEAVE_OPTIONS,
  (context, _values, [name]) => storeLeave(context, name === undefined ? {} : { name }),
  leaveText,
  "optional",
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
  1,
);

/** `session rebind SESSION`: the exact Codex reset transition, observed by a launcher. */
export const sessionRebind: Handler = storeVerb(
  "session rebind",
  REBIND_OPTIONS,
  (context, values, [name]) =>
    storeSessionRebind(context, {
      from: required(values, "from"),
      name: name!,
      to: required(values, "to"),
      version: VERSION,
    }),
  rebindText,
  1,
);
