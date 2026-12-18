// `role join [ADDRESS] [--replace]` and `handoff open|ready|send|complete|cancel|show`. Each prints one
// JSON object on stdout. A refusal prints one `{"error":CODE}` line on stderr and exits 3, a
// transient failure exits 1 and a usage error exits 2.
import { realpathSync } from "node:fs";
import { parseArgs } from "node:util";

import { parseAddress } from "../../core/address.ts";
import type { Handler, Io } from "../../core/cli/io.ts";
import { VERSION } from "../../core/cli/version.ts";
import { systemGit } from "../../core/git.ts";
import { roleWorkingDirectory } from "../../registry/roleDirectory.ts";
import { type Harness, HARNESSES } from "../../registry/schema.ts";
import type { HandoffMove } from "../../store/sessions/handoffs.ts";
import {
  type JoinOutput,
  storeHandoffMove,
  storeHandoffOpen,
  storeHandoffReady,
  storeHandoffShow,
  storeJoin,
} from "../../store/sessions/service.ts";
import { required, text, Usage, verbFamily } from "../args.ts";
import { type SkillSync, syncJoinedSkills } from "../managedSkills.ts";
import { type InstructionsRefresh, refreshInstructions } from "../project/instructions.ts";
import { storeContext, storeVerb } from "./context.ts";

export const JOIN_OPTIONS = {
  "default-role": { type: "boolean" },
  replace: { type: "boolean" },
} as const;
export const HANDOFF_OPEN_OPTIONS = { harness: { type: "string" } } as const;
export const HANDOFF_READY_OPTIONS = {} as const;
export const HANDOFF_ID_OPTIONS = { id: { type: "string" } } as const;

const joinVerb = verbFamily((io: Io, root: string) => ({
  ...storeContext(io, root),
  io,
}));

/**
 * `role join [ADDRESS]` binds or resumes the calling session, `role join ADDRESS --replace` takes
 * a role over on the same harness; a plain shell is `session-required`.
 */
export const roleJoin: Handler = joinVerb(
  "role join",
  JOIN_OPTIONS,
  async (
    context,
    values,
    [address],
  ): Promise<JoinOutput & { instructions?: InstructionsRefresh; skillSync?: unknown }> => {
    const replace = values.replace === true;
    const defaultRole = values["default-role"] === true;
    if (address === undefined) {
      if (replace || defaultRole) {
        throw new Usage(`--${replace ? "replace" : "default-role"} needs ADDRESS`);
      }
    } else {
      const { role } = parseAddress(address);
      if (defaultRole && role !== null) {
        throw new Usage("--default-role needs APP, not APP/ROLE");
      }
    }
    // The skills install before the join writes, so a refused install leaves no binding or session.
    // The managed instructions of a standalone root refresh at the same point.
    const sync: { value: SkillSync | null } = { value: null };
    const refreshed: { value?: InstructionsRefresh } = {};
    const joined = await storeJoin(context, {
      cwd: context.cwd,
      ...(defaultRole ? { defaultRole } : {}),
      prepare: (role) => {
        sync.value = syncJoinedSkills(
          context.io,
          roleWorkingDirectory(realpathSync(context.layout.root), context.layout.config, role),
        );
        refreshed.value = refreshInstructions(
          systemGit(context.env),
          context.io.entry,
          context.layout,
        );
      },
      replace,
      version: VERSION,
      ...(address === undefined ? {} : { address }),
    });
    const output =
      refreshed.value === undefined ? joined : { ...joined, instructions: refreshed.value };
    return sync.value === null || !("session" in joined)
      ? output
      : { ...output, skillSync: sync.value };
  },
  "optional",
);

/** The number of `ADDRESS...` positionals, counted leniently; the strict parse reports errors. */
function positionalCount(args: readonly string[]): number {
  try {
    return parseArgs({
      allowPositionals: true,
      args: [...args],
      options: HANDOFF_OPEN_OPTIONS,
      strict: false,
    }).positionals.length;
  } catch {
    return 0;
  }
}

/**
 * `handoff open --harness claude|codex [ADDRESS...]`: no address opens it for every role not on
 * the harness.
 */
export const handoffOpen: Handler = (io, root, args) =>
  storeVerb(
    "handoff open",
    HANDOFF_OPEN_OPTIONS,
    (context, values, addresses) => {
      const to = required(values, "harness");
      if (!(HARNESSES as readonly string[]).includes(to)) {
        throw new Usage(`--harness must be ${HARNESSES.join(" or ")}`, "option-value");
      }
      for (const address of addresses) {
        parseAddress(address);
      }
      return storeHandoffOpen(context, { addresses: [...addresses], to: to as Harness });
    },
    positionalCount(args),
  )(io, root, args);

/** `handoff ready [ADDRESS]`: the source session's own role, or another role to recover. */
export const handoffReady: Handler = storeVerb(
  "handoff ready",
  HANDOFF_READY_OPTIONS,
  (context, _values, [address]) => {
    if (address !== undefined) {
      parseAddress(address);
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
