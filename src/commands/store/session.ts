// `crew join`, `crew leave`, `crew promote`, `session rebind` and `session end`. A refusal prints one stderr line
// and exits 3, a transient failure exits 1 and a usage error
// exits 2.
import { readFileSync } from "node:fs";

import { resolveTargetList } from "../../core/address.ts";
import type { Handler } from "../../core/cli/io.ts";
import { VERSION } from "../../core/cli/version.ts";
import { type Harness, HARNESSES } from "../../registry/schema.ts";
import { storeSessionRebind } from "../../store/sessions/rebind.ts";
import {
  type JoinOutput,
  storeJoin,
  storeLeave,
  storePromote,
  storeRecordJoin,
  storeVibeEnd,
  storeVibeJoin,
} from "../../store/sessions/service.ts";
import { conversationId, required, text, Usage, verbFamily, wellFormed } from "../args.ts";
import { endText, joinText, leaveText, promoteText, rebindText } from "../crewText.ts";
import { JOIN_INSTRUCTIONS } from "../joinInstructions.ts";
import { storeVerb } from "./context.ts";

export const JOIN_OPTIONS = {
  conversation: { type: "string" },
  harness: { type: "string" },
  instructions: { type: "boolean" },
  "vibe-hook": { type: "boolean" },
} as const;
export const PROMOTE_OPTIONS = {
  harness: { type: "string" },
  session: { type: "string" },
} as const;
export const REBIND_OPTIONS = { from: { type: "string" }, to: { type: "string" } } as const;

/** The harness that `--harness` names. */
function harnessName(value: string): Harness {
  return wellFormed(
    "--harness",
    value,
    (name) => (HARNESSES as readonly string[]).includes(name),
    HARNESSES.join(", "),
  ) as Harness;
}

/**
 * `crew join [CREW]` adds the calling session to a crew or resumes its membership; a plain shell is
 * `session-required`. The joining session gets the rules for its work. `crew join CREW --harness
 * HARNESS --conversation ID` joins another session, which gets them when it asks.
 */
const joinCrew = storeVerb(
  "crew join",
  JOIN_OPTIONS,
  async (context, values, [address]): Promise<JoinOutput & { instructions?: string }> => {
    const vibeHook = values["vibe-hook"] === true;
    const harness = text(values, "harness");
    const conversation = text(values, "conversation");
    if ((harness === undefined) !== (conversation === undefined)) {
      throw new Usage("--harness and --conversation go together");
    }
    if (vibeHook && (address === undefined || harness !== undefined)) {
      throw new Usage("--vibe-hook needs CREW without other options");
    }
    if (harness !== undefined) {
      if (address === undefined) {
        throw new Usage("CREW is required with --harness");
      }
      return storeRecordJoin(context, {
        address,
        conversation: conversationId("--conversation", conversation!),
        harness: harnessName(harness),
        version: VERSION,
      });
    }
    const request = { version: VERSION, ...(address === undefined ? {} : { address }) };
    const joined = vibeHook
      ? await storeVibeJoin(context, { ...request, address: address! }, hookInput())
      : await storeJoin(context, request);
    return { ...joined, instructions: JOIN_INSTRUCTIONS };
  },
  joinText,
  ["[CREW]"],
);

/** `crew join --instructions` reads nothing else, so any session can read the rules again. */
const joinInstructions = verbFamily(() => null)(
  "crew join",
  { instructions: JOIN_OPTIONS.instructions },
  () => ({ instructions: JOIN_INSTRUCTIONS, schema: 1 }),
  ({ instructions }) => instructions,
);

export const crewJoin: Handler = (io, root, args) =>
  (args.includes("--instructions") ? joinInstructions : joinCrew)(io, root, args);

/** `crew leave [SESSION]`: remove the calling session or the named one from its crew. */
export const crewLeave: Handler = storeVerb(
  "crew leave",
  {},
  (context, _values, [name]) => storeLeave(context, name === undefined ? {} : { name }),
  leaveText,
  ["[SESSION]"],
);

/**
 * `crew promote --session NAME` makes the session its crew's lead; `crew promote ADDRESS...
 * --harness HARNESS` does so for the first session of the harness in each crew addressed.
 */
export const crewPromote: Handler = storeVerb(
  "crew promote",
  PROMOTE_OPTIONS,
  (context, values, addresses) => {
    const harness = text(values, "harness");
    const name = text(values, "session");
    if ((harness === undefined) === (name === undefined)) {
      throw new Usage("give --session, or ADDRESS with --harness");
    }
    if (name !== undefined) {
      if (addresses.length > 0) {
        throw new Usage("--session takes no ADDRESS");
      }
      return storePromote(context, { name });
    }
    if (addresses.length === 0) {
      throw new Usage("ADDRESS is required with --harness");
    }
    return storePromote(context, {
      crews: resolveTargetList(context.layout.config.apps, addresses),
      harness: harnessName(harness!),
    });
  },
  promoteText,
  ["[ADDRESS...]"],
);

/** Read native hook JSON. A malformed startup still reaches the marker invalidation path. */
function hookInput(): unknown {
  try {
    return JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return null;
  }
}

/** `session end CREW`: the Vibe end hook. */
export const sessionEnd: Handler = storeVerb(
  "session end",
  {},
  (context, _values, [address]) => storeVibeEnd(context, address!, hookInput()),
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
