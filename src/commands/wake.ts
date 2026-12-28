// `wake pause` and `wake resume`: pausing or resuming workspace wakes. Neither needs a session.
// `status` reports whether wakes are paused.
import type { Handler } from "../core/cli/io.ts";
import { textOf, titled } from "../core/cli/text.ts";
import { roleAddresses } from "../core/configuration/layout.ts";
import {
  setWorkspaceWakePaused,
  workspaceWakePaused,
} from "../core/configuration/workspaceWake.ts";
import { withOneOffs } from "../registry/sessions.ts";
import { readRegistry } from "../registry/store.ts";
import { type StoreServiceContext, withStore } from "../store/context.ts";
import { Store } from "../store/db.ts";
import { wakeOwner } from "../store/messages/service.ts";
import type { Asked } from "./args.ts";
import type { SessionLookup } from "./sessionLookup.ts";
import { storeVerb } from "./store/context.ts";

function pauseText(
  { paused }: { readonly paused: boolean },
  _find: SessionLookup,
  { about }: Asked,
): string {
  const wakes = titled("Wakes", about, "of");
  return paused
    ? `${wakes} are paused; messages are still stored\nNext: wake resume\n`
    : `${wakes} are not paused\n`;
}

function resumeText(
  {
    paused,
    wakes,
  }: {
    readonly paused: boolean;
    readonly wakes: readonly { readonly address: string; readonly status: string }[];
  },
  _find: SessionLookup,
  { about }: Asked,
): string {
  return textOf([
    `${titled("Wakes", about, "of")} are ${paused ? "still paused" : "on"}`,
    ...wakes.map(({ address, status }) =>
      status === "accepted"
        ? `Woke ${address}`
        : `${address} sees its messages when it next reads them`,
    ),
  ]);
}

export const wakePause: Handler = storeVerb(
  "wake pause",
  {},
  async ({ layout }) => {
    await setWorkspaceWakePaused(layout, true);
    return { paused: workspaceWakePaused(layout) };
  },
  pauseText,
);

/**
 * Resume workspace wakes, then wake each role's sessions that have messages waiting. The store
 * opens first, so a store that cannot be opened leaves wakes paused.
 */
export async function resumeWakes(context: StoreServiceContext) {
  const { layout } = context;
  const resume = async () => {
    await setWorkspaceWakePaused(layout, false);
    return workspaceWakePaused(layout);
  };
  // Without a store no message waits.
  const existing = Store.readLayout(layout);
  existing?.close();
  if (existing === null) {
    return { paused: await resume(), schema: 2, wakes: [] };
  }
  return withStore(context, async (store) => {
    const paused = await resume();
    const wakes = [];
    for (const address of paused
      ? []
      : withOneOffs(readRegistry(layout), roleAddresses(layout.config).sort())) {
      // eslint-disable-next-line no-await-in-loop
      const wake = await wakeOwner(context, store, address);
      if (wake.status !== "none") {
        wakes.push({ address, ...wake });
      }
    }
    return { paused, schema: 2, wakes };
  });
}

export const wakeResume: Handler = storeVerb("wake resume", {}, resumeWakes, resumeText);
