// `role join [ADDRESS] [--replace]`, `role rebind` and `role mistral-session-end`. Each prints one
// JSON object on stdout. A refusal prints one `{"error":CODE}` line on stderr and exits 3, a
// transient failure exits 1 and a usage error exits 2.
import { readFileSync, realpathSync } from "node:fs";

import { parseAddress } from "../../core/address.ts";
import type { Handler, Io } from "../../core/cli/io.ts";
import { VERSION } from "../../core/cli/version.ts";
import { systemGit } from "../../core/git.ts";
import { roleWorkingDirectory } from "../../registry/roleDirectory.ts";
import {
  type SessionOutput,
  storeJoin,
  storeMistralEnd,
  storeMistralJoin,
  storeRoleRebind,
} from "../../store/sessions/service.ts";
import { required, Usage, verbFamily } from "../args.ts";
import { type SkillSync, syncJoinedSkills } from "../managedSkills.ts";
import { type InstructionsRefresh, refreshInstructions } from "../project/instructions.ts";
import { storeContext, storeVerb } from "./context.ts";

export const JOIN_OPTIONS = {
  "default-role": { type: "boolean" },
  "mistral-hook": { type: "boolean" },
  replace: { type: "boolean" },
} as const;
export const REBIND_OPTIONS = { from: { type: "string" }, to: { type: "string" } } as const;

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
  ): Promise<SessionOutput & { instructions?: InstructionsRefresh; skillSync?: unknown }> => {
    const replace = values.replace === true;
    const defaultRole = values["default-role"] === true;
    const mistralHook = values["mistral-hook"] === true;
    if (mistralHook && (address === undefined || defaultRole)) {
      throw new Usage("--mistral-hook needs an exact ADDRESS without --default-role");
    }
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
    const request = {
      cwd: context.cwd,
      ...(defaultRole ? { defaultRole } : {}),
      prepare: (role: string) => {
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
    };
    const joined = mistralHook
      ? await storeMistralJoin(context, { ...request, address: address! }, hookInput())
      : await storeJoin(context, request);
    const output =
      refreshed.value === undefined ? joined : { ...joined, instructions: refreshed.value };
    return sync.value === null ? output : { ...output, skillSync: sync.value };
  },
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

export const roleMistralSessionEnd: Handler = storeVerb(
  "role mistral-session-end",
  {},
  (context, _values, [address]) => storeMistralEnd(context, address!, hookInput()),
  1,
);

/** The operator's exact reset transition, observed by Workspace Kit. */
export const roleRebind: Handler = storeVerb(
  "role rebind",
  REBIND_OPTIONS,
  (context, values, [address]) => {
    parseAddress(address!);
    return storeRoleRebind(context, {
      address: address!,
      from: required(values, "from"),
      to: required(values, "to"),
      version: VERSION,
    });
  },
  1,
);
