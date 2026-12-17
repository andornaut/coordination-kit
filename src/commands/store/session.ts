// `join [ADDRESS] [--replace]` and `handoff open|ready|send|complete|cancel|show`. Each prints one
// JSON object on stdout. A refusal prints one `{"error":CODE}` line on stderr and exits 3, a
// transient failure exits 1 and a usage error exits 2.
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

export const JOIN_OPTIONS = {
  "default-role": { type: "boolean" },
  replace: { type: "boolean" },
} as const;
export const HANDOFF_OPEN_OPTIONS = {} as const;
export const HANDOFF_READY_OPTIONS = {} as const;
export const HANDOFF_ID_OPTIONS = { id: { type: "string" } } as const;

/** Reject a malformed address as a usage error; resolution refusals come from the service. */
function checkAddress(value: string): void {
  try {
    parseAddress(value);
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

/**
 * `join [ADDRESS]` binds or resumes the calling session, `join ADDRESS --replace` takes a role
 * over on the same harness; a plain shell is `session-required`.
 */
export const join: Handler = joinVerb(
  "join",
  JOIN_OPTIONS,
  async (context, values, [address]): Promise<JoinOutput & { skillSync?: unknown }> => {
    const replace = values.replace === true;
    const defaultRole = values["default-role"] === true;
    if (address === undefined) {
      if (replace || defaultRole) {
        throw new Usage(`--${replace ? "replace" : "default-role"} needs ADDRESS`);
      }
    } else {
      checkAddress(address);
      if (defaultRole && parseAddress(address).role !== null) {
        throw new Usage("--default-role needs APP, not APP/ROLE");
      }
    }
    const joined = await storeJoin(context, {
      cwd: context.cwd,
      ...(defaultRole ? { defaultRole } : {}),
      replace,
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
  "optional",
);

/** `handoff open claude|codex [ADDRESS...]`: no address opens it for every role not on HARNESS. */
export const handoffOpen: Handler = (io, root, args) =>
  storeVerb(
    "handoff open",
    HANDOFF_OPEN_OPTIONS,
    (context, _values, [to, ...addresses]) => {
      if (!(HARNESSES as readonly string[]).includes(to!)) {
        throw new Usage();
      }
      for (const address of addresses) {
        checkAddress(address);
      }
      return storeHandoffOpen(context, { addresses, to: to as Harness });
    },
    Math.max(args.length, 1),
  )(io, root, args);

/** `handoff ready [ADDRESS]`: the source session's own role, or another role to recover. */
export const handoffReady: Handler = storeVerb(
  "handoff ready",
  HANDOFF_READY_OPTIONS,
  (context, _values, [address]) => {
    if (address !== undefined) {
      checkAddress(address);
    }
    return storeHandoffReady(context, address === undefined ? {} : { address });
  },
  "optional",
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
