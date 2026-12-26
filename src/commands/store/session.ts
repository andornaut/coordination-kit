// `session join`, `session leave`, `session rebind` and `session end`. A refusal prints one stderr
// line and exits 3, a transient failure exits 1 and a usage error exits 2.
import { readFileSync } from "node:fs";

import type { Handler } from "../../core/cli/io.ts";
import { VERSION } from "../../core/cli/version.ts";
import { storeSessionRebind } from "../../store/sessions/rebind.ts";
import {
  type JoinOutput,
  storeJoin,
  storeLeave,
  storeRecordJoin,
  storeVibeEnd,
  storeVibeJoin,
} from "../../store/sessions/service.ts";
import { conversationId, harnessName, required, text, Usage, verbFamily } from "../args.ts";
import { JOIN_INSTRUCTIONS } from "../joinInstructions.ts";
import { endText, joinText, leaveText, rebindText } from "../sessionText.ts";
import { storeVerb } from "./context.ts";

export const JOIN_OPTIONS = {
  conversation: { type: "string" },
  harness: { type: "string" },
  instructions: { type: "boolean" },
  "vibe-hook": { type: "boolean" },
} as const;
export const REBIND_OPTIONS = { from: { type: "string" }, to: { type: "string" } } as const;

/**
 * `session join [ADDRESS]` adds the calling session to a role or resumes its membership; a plain
 * shell is `session-required`. The joining session gets the rules for its work. `session join
 * ADDRESS --harness HARNESS --conversation ID` joins another session, which gets them when it asks.
 */
const joinSession = storeVerb(
  "session join",
  JOIN_OPTIONS,
  async (context, values, [address]): Promise<JoinOutput & { instructions?: string }> => {
    const vibeHook = values["vibe-hook"] === true;
    const harness = text(values, "harness");
    const conversation = text(values, "conversation");
    if ((harness === undefined) !== (conversation === undefined)) {
      throw new Usage("--harness and --conversation go together");
    }
    if (vibeHook && (address === undefined || harness !== undefined)) {
      throw new Usage("--vibe-hook needs ADDRESS without other options");
    }
    if (harness !== undefined) {
      if (address === undefined) {
        throw new Usage("ADDRESS is required with --harness");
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
  ["[ADDRESS]"],
);

/** `session join --instructions` reads nothing else, so any session can read the rules again. */
const joinInstructions = verbFamily(() => null)(
  "session join",
  { instructions: JOIN_OPTIONS.instructions },
  () => ({ instructions: JOIN_INSTRUCTIONS, schema: 1 }),
  ({ instructions }) => instructions,
);

export const sessionJoin: Handler = (io, root, args) =>
  (args.includes("--instructions") ? joinInstructions : joinSession)(io, root, args);

/** `session leave [SESSION]`: remove the calling session or the named one from its role. */
export const sessionLeave: Handler = storeVerb(
  "session leave",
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

/** `session end ADDRESS`: the Vibe end hook. */
export const sessionEnd: Handler = storeVerb(
  "session end",
  {},
  (context, _values, [address]) => storeVibeEnd(context, address!, hookInput()),
  endText,
  ["ADDRESS"],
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
