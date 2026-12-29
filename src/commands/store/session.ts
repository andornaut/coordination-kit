// `session join`, `session remove` and `session lead`. A refusal prints one stderr
// line and exits 3, a transient failure exits 1 and a usage error exits 2.
import { resolve } from "node:path";

import { parseAddress, resolveTargetList } from "../../core/address.ts";
import type { Handler } from "../../core/cli/io.ts";
import { VERSION } from "../../core/cli/version.ts";
import { archiveRemoved, placePiRoam, type SystemPorts } from "../../launch/index.ts";
import type { StoreServiceContext } from "../../store/context.ts";
import {
  type JoinOutput,
  storeJoin,
  storeLead,
  storeRecordJoin,
  storeSessionRemove,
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
import { launchPorts, launchSessions } from "../launch/coordination.ts";
import {
  joinText,
  leadText,
  type SessionJoinOutput,
  type SessionRemoval,
  sessionRemoveText,
} from "../sessionText.ts";
import { lastingEntry } from "../setup/pin.ts";
import { joinInstructions } from "../workInstructions.ts";
import { storeContext, storeVerb } from "./context.ts";

export const JOIN_OPTIONS = {
  conversation: { type: "string" },
  harness: { type: "string" },
} as const;

/**
 * The result of a join, for a Pi Roam session with why its server gives it no folder or its project
 * no Session defaults, if so.
 */
function placed(
  { entry, env, layout }: StoreServiceContext,
  joined: JoinOutput,
): SessionJoinOutput {
  const { conversation, harness } = joined.session;
  if (harness !== "pi-roam") {
    return joined;
  }
  const { config, root } = layout;
  const warning = placePiRoam(entry === undefined ? {} : { entry }, config.launch, {
    folder: resolve(root, config.projects[parseAddress(joined.address).project]!.path),
    session: conversation,
    sessionList: () => launchSessions(layout, env),
  });
  return warning === undefined ? joined : { ...joined, warning };
}

/**
 * `session join [ADDRESS]` adds the calling session to a role or resumes its membership; a plain
 * shell is `session-required`. The joining session gets the rules for its work. `session join
 * ADDRESS --harness HARNESS --conversation ID` joins another session, which gets them when it asks.
 */
export const sessionJoin: Handler = storeVerb(
  "session join",
  JOIN_OPTIONS,
  async (context, values, [address]): Promise<SessionJoinOutput> => {
    const harness = text(values, "harness");
    const conversation = text(values, "conversation");
    if ((harness === undefined) !== (conversation === undefined)) {
      throw new Usage("--harness and --conversation go together");
    }
    if (harness !== undefined) {
      if (address === undefined) {
        throw new Usage("ADDRESS is required with --harness");
      }
      return placed(
        context,
        await storeRecordJoin(context, {
          address,
          conversation: conversationId("--conversation", conversation!),
          harness: harnessName(harness),
          version: VERSION,
        }),
      );
    }
    const request = { version: VERSION, ...(address === undefined ? {} : { address }) };
    const joined = await storeJoin(context, request);
    const { entry, layout } = context;
    const lasting = lastingEntry(layout.root, entry);
    return {
      ...placed(context, joined),
      instructions: joinInstructions(lasting, layout, joined.address),
    };
  },
  joinText,
  ["[ADDRESS]"],
);

/**
 * `session remove [ADDRESS]`: remove the calling session, or that of a role, from its role. The
 * conversation of a one-off session that did not remove itself is then archived, with `system` in place
 * of the real harnesses in a test.
 */
export const removeCommand = (system: SystemPorts = {}): Handler =>
  verbFamily((io, root) => ({ context: storeContext(io, root), io, root }))(
    "session remove",
    HARNESS_OPTIONS,
    async ({ context, io, root }, values, [address]): Promise<SessionRemoval> => {
      const harness = text(values, "harness");
      if (address === undefined && harness !== undefined) {
        throw new Usage("ADDRESS is required with --harness");
      }
      const { ended, removed } = await storeSessionRemove(
        context,
        address === undefined
          ? undefined
          : { address, ...(harness === undefined ? {} : { harness: harnessName(harness) }) },
      );
      const ports = { ...launchPorts(io, root), ...system };
      const warnings = ended === null ? [] : await archiveRemoved(ports, root, ended);
      return { ...removed, warnings };
    },
    sessionRemoveText,
    ["[ADDRESS]"],
  );

/** `session lead ADDRESS... --harness HARNESS`: the harness's session leads each role addressed. */
export const sessionLead: Handler = storeVerb(
  "session lead",
  HARNESS_OPTIONS,
  (context, values, addresses) => {
    const harness = harnessName(required(values, "harness"));
    const { config } = context.layout;
    return storeLead(context, { harness, roles: resolveTargetList(config.projects, addresses) });
  },
  leadText,
  ["ADDRESS..."],
);
