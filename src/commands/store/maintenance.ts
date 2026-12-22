import type { Handler } from "../../core/cli/io.ts";
import { counted } from "../../core/cli/text.ts";
import { storeRebuild } from "../../store/maintenance/rebuild.ts";
import { storeVerb } from "./context.ts";

export const STORE_REBUILD_OPTIONS = {} as const;

export const storeRebuildCommand: Handler = storeVerb(
  "store rebuild",
  STORE_REBUILD_OPTIONS,
  (context) => storeRebuild(context),
  ({ events }) => `Verified the journal and rebuilt the store from ${counted(events, "event")}\n`,
);
