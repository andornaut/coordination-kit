import type { Handler } from "../../core/cli/io.ts";
import { storeRebuild } from "../../store/maintenance/rebuild.ts";
import { CALLER } from "../args.ts";
import { storeVerb } from "./context.ts";

export const STORE_REBUILD_OPTIONS = CALLER;

export const storeRebuildCommand: Handler = storeVerb(
  "store rebuild",
  STORE_REBUILD_OPTIONS,
  (context) => storeRebuild(context),
);
