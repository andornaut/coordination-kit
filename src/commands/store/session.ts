// `join [ADDRESS]` and `handoff open|ready|send|complete|cancel|show`. Each prints one JSON object
// on stdout. A refusal prints `coordination-kit: CODE` on stderr and exits 1, and a usage error
// exits 2.
import { AddressError, parseAddress } from "../../core/address.ts";
import type { Handler, Io } from "../../core/cli/io.ts";
import { VERSION } from "../../core/cli/version.ts";
import { type Harness, HARNESSES } from "../../registry/schema.ts";
import { readRegistry } from "../../registry/store.ts";
import type { HandoffMove } from "../../store/sessions/handoffs.ts";
import {
  type JoinOutput,
  storeHandoffMove,
  storeHandoffOpen,
  storeHandoffReady,
  storeHandoffShow,
  storeJoin,
} from "../../store/sessions/service.ts";
import { errorMessage, required, text, Usage, verbFamily } from "../args.ts";
import { syncJoinedSkills } from "../managedSkills.ts";
import { roleCwd } from "../roleList.ts";
import { storeContext, storeVerb } from "./context.ts";

export const JOIN_OPTIONS = {} as const;
export const HANDOFF_OPEN_OPTIONS = {} as const;
export const HANDOFF_ID_OPTIONS = { id: { type: "string" } } as const;

/** Reject a malformed address as a usage error; resolution refusals come from the service. */
function checkAddress(value: string, all: boolean): void {
  try {
    parseAddress(value, { all });
  } catch (error) {
    if (error instanceof AddressError) {
      throw new Usage(errorMessage(error));
    }
    throw error;
  }
}

const joinVerb = verbFamily("store", (io: Io, root: string) => ({
  ...storeContext(io, root),
  io,
}));

function joinWith(positionals: number): Handler {
  return joinVerb(
    "join",
    JOIN_OPTIONS,
    async (context, _values, [address]): Promise<JoinOutput & { skillSync?: unknown }> => {
      if (address !== undefined) {
        checkAddress(address, false);
      }
      const joined = await storeJoin(context, {
        cwd: context.cwd,
        version: VERSION,
        ...(address === undefined ? {} : { address }),
      });
      if (!("session" in joined) || context.layout.externalRoot !== undefined) {
        return joined;
      }
      const skillSync = syncJoinedSkills(
        context.io,
        roleCwd(context.layout, readRegistry(context.layout), joined.role),
        joined.harness,
        joined.bound,
      );
      return skillSync === null ? joined : { ...joined, skillSync };
    },
    positionals,
  );
}

const joinBare = joinWith(0);
const joinAddress = joinWith(1);

/** `join [ADDRESS]`: bind or resume the calling session; a plain shell is `session-required`. */
export const join: Handler = (io, root, args) =>
  (args.length === 0 ? joinBare : joinAddress)(io, root, args);

/** `handoff open claude|codex ADDRESS...|all`. */
export const handoffOpen: Handler = (io, root, args) =>
  storeVerb(
    "handoff open",
    HANDOFF_OPEN_OPTIONS,
    (context, _values, [to, ...addresses]) => {
      if (!(HARNESSES as readonly string[]).includes(to!) || addresses.length === 0) {
        throw new Usage();
      }
      for (const address of addresses) {
        if (address !== "all") {
          checkAddress(address, true);
        }
      }
      return storeHandoffOpen(context, { addresses, to: to as Harness });
    },
    Math.max(args.length, 2),
  )(io, root, args);

export const handoffReady: Handler = storeVerb(
  "handoff ready",
  HANDOFF_ID_OPTIONS,
  (context, values) => {
    const id = text(values, "id");
    return storeHandoffReady(context, id === undefined ? {} : { id });
  },
);

function move(command: string, state: HandoffMove): Handler {
  return storeVerb(command, HANDOFF_ID_OPTIONS, (context, values) =>
    storeHandoffMove(context, { id: required(values, "id"), state }),
  );
}

export const handoffSend = move("handoff send", "sent");
export const handoffComplete = move("handoff complete", "completed");
export const handoffCancel = move("handoff cancel", "cancelled");

export const handoffShow: Handler = storeVerb(
  "handoff show",
  HANDOFF_ID_OPTIONS,
  (context, values) => {
    const id = text(values, "id");
    return storeHandoffShow(context, id === undefined ? {} : { id });
  },
);
