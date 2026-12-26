// `session join`, `session remove`, `session lead` and `session end`. A refusal prints one stderr
// line and exits 3, a transient failure exits 1 and a usage error exits 2.
import { readFileSync } from "node:fs";

import { resolveTargetList } from "../../core/address.ts";
import type { Handler } from "../../core/cli/io.ts";
import { VERSION } from "../../core/cli/version.ts";
import { readRegistry } from "../../registry/store.ts";
import {
  type JoinOutput,
  storeJoin,
  storeLead,
  storeRecordJoin,
  storeSessionRemove,
  storeVibeEnd,
  storeVibeJoin,
} from "../../store/sessions/service.ts";
import {
  conversationId,
  HARNESS_OPTIONS,
  harnessName,
  required,
  text,
  Usage,
  verbFamily,
} from "../args.ts";
import { JOIN_INSTRUCTIONS } from "../joinInstructions.ts";
import { endText, joinText, leadText, sessionRemoveText } from "../sessionText.ts";
import { storeVerb } from "./context.ts";

export const JOIN_OPTIONS = {
  conversation: { type: "string" },
  harness: { type: "string" },
  instructions: { type: "boolean" },
  "vibe-hook": { type: "boolean" },
} as const;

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

/** `session remove [SESSION]`: remove the calling session or the named one from its role. */
export const sessionRemove: Handler = storeVerb(
  "session remove",
  {},
  (context, _values, [name]) => storeSessionRemove(context, name === undefined ? {} : { name }),
  sessionRemoveText,
  ["[SESSION]"],
);

/** `session lead ADDRESS... --harness HARNESS`: the harness's session leads each role addressed. */
export const sessionLead: Handler = storeVerb(
  "session lead",
  HARNESS_OPTIONS,
  (context, values, addresses) => {
    const harness = harnessName(required(values, "harness"));
    const { config } = context.layout;
    const roles = resolveTargetList(
      config.projects,
      addresses,
      () => readRegistry(context.layout).sessions,
    );
    return storeLead(context, { harness, roles });
  },
  leadText,
  ["ADDRESS..."],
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
