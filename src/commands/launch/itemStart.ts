// The work item of a one-off session: its assignment by `session start --work`, and whether the session
// lost it.
import { setTimeout } from "node:timers/promises";

import { itemOf } from "../../core/address.ts";
import type { Io } from "../../core/cli/io.ts";
import { errorMessage } from "../../core/errors.ts";
import type { Coordination } from "../../launch/index.ts";
import { registry, type StoreServiceContext, withStore } from "../../store/context.ts";
import { readWorkRecord } from "../../store/work-records/work.ts";
import {
  type Pulled,
  pullJournal,
  syncAfter,
  syncNeedsHandling,
  type SyncNote,
} from "../../work/journalSync.ts";
import { workStart, workStartAddress } from "../../work/live.ts";
import { resolveItem } from "../../work/projects.ts";
import { workContext } from "../workContext.ts";

/**
 * The names of the registered one-off sessions that had the item that they were started for and no longer
 * have it: it is closed, or was dropped by them or taken from them. One that never got its item is none.
 */
export async function itemLosers(context: StoreServiceContext): Promise<string[]> {
  const started = registry(context).sessions.filter(({ address }) => itemOf(address) !== undefined);
  return started.length === 0
    ? []
    : withStore(
        context,
        (store) =>
          started
            .filter(({ address, joinedAt, name }) => {
              const [repository, id] = itemOf(address)!.split(":") as [string, string];
              const record = readWorkRecord(store, { id, repository });
              const { assignee = null, finishedAt = null, previous = [] } = record ?? {};
              // An earlier session of the name may have had the item too.
              const had = [...previous, ...(assignee === null ? [] : [assignee])].some(
                ({ session, takenAt }) => session === name && takenAt >= joinedAt,
              );
              return had && (assignee?.session !== name || finishedAt !== null);
            })
            .map(({ name }) => name),
        { existingOnly: true },
      );
}

/** How long a wake that failed waits for its one retry: a Codex turn that just begins refuses it. */
const WAKE_RETRY_MS = 1_000;

/** Why `act` fails, by its error or its result, or null. */
async function failure(act: () => Promise<string | null>): Promise<string | null> {
  try {
    return await act();
  } catch (error) {
    return errorMessage(error);
  }
}

/** The calls of the launch layer that start a one-off session for an item, as the caller of `io`. */
export function itemStarts(io: Io, root: string): Pick<Coordination, "giveItem" | "itemAddress"> {
  /** The published journal, which the command imports once, before its checks. */
  let pulled: Promise<Pulled | null> | undefined;
  const named = (item: string) => {
    const context = workContext(io, root);
    const ref = resolveItem(context.git, context.projects, context.cwd, item);
    pulled ??= pullJournal(context, ref.project);
    return { context, pulled, ref };
  };
  return {
    giveItem: async ({ harness, item, reassign }) => {
      const { context, pulled: journal, ref } = named(item);
      const input = { harness, pulled: await journal, reassign };
      const { id, wake, warnings } = await workStart(context, ref, input);
      // It is stored, so what fails from here on is a problem of its own.
      let unwoken = await failure(wake);
      if (unwoken !== null) {
        await setTimeout(WAKE_RETRY_MS);
        unwoken = await failure(wake);
      }
      let sync: SyncNote | null = null;
      const failed = await failure(async () => {
        sync = await syncAfter(context, ref.project, input.pulled);
        return null;
      });
      return {
        id,
        unshared:
          failed !== null || syncNeedsHandling(sync)
            ? `assigned here, but not shared${failed === null ? "" : `: ${failed}`}. ` +
              `Run work sync ${ref.project.id}`
            : null,
        unwoken:
          unwoken === null
            ? null
            : `has the item, but was not woken: ${unwoken}. Run the same command again`,
        warnings: warnings.map(({ code, message }) => ({ code, message })),
      };
    },
    itemAddress: async ({ address, harness, item, reassign }) => {
      const { context, pulled: journal, ref } = named(item);
      await journal;
      return workStartAddress(context, ref, { harness, reassign, role: address });
    },
  };
}
