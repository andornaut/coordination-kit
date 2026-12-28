// The end of the one-off sessions whose task or work item is finished.
import { isOneOff, sessionArgs } from "../../core/address.ts";
import type { Io } from "../../core/cli/io.ts";
import { errorMessage } from "../../core/errors.ts";
import { endFinished, type SystemPorts } from "../../launch/index.ts";
import { registry, type StoreServiceContext } from "../../store/context.ts";
import { located } from "../args.ts";
import { launchPorts } from "./coordination.ts";

/**
 * Have a detached process end each one-off session whose work is finished, also when the
 * work ended long ago and an earlier stop missed it. A failure is a warning of `io` alone, because
 * the command that calls this is done.
 */
export async function endFinishedSessions(
  io: Io,
  context: StoreServiceContext,
  system: SystemPorts,
): Promise<void> {
  let stops = ["session stop ADDRESS --harness HARNESS"];
  let warnings: string[];
  try {
    const oneOffs = registry(context).sessions.filter(({ address }) => isOneOff(address));
    if (oneOffs.length === 0) {
      return;
    }
    stops = oneOffs.map((session) => `session stop ${sessionArgs(session)}`);
    const { root } = context.layout;
    warnings = await endFinished({ ...launchPorts(io, root), ...system }, root);
  } catch (error) {
    warnings = [
      `whether a one-off session is finished is unknown: ${errorMessage(error)}. ` +
        `The next work command that changes an item looks again. To end one now, run ${stops.join(" or ")}`,
    ];
  }
  for (const warning of warnings) {
    io.err(`coordination-kit: warning: ${located(io, warning)}\n`);
  }
}

/**
 * Run `act`, which can take the item of a one-off session or import that another clone closed it, and
 * then `endFinishedSessions`, also when `act` is refused after its import.
 */
export async function endingItems<T>(
  io: Io,
  context: StoreServiceContext,
  system: SystemPorts,
  act: () => Promise<T>,
): Promise<T> {
  try {
    return await act();
  } finally {
    await endFinishedSessions(io, context, system);
  }
}
