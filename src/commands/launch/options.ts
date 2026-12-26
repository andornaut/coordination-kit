// The options of the commands that start, stop and observe sessions.
import { HARNESS_OPTIONS } from "../args.ts";

const SELECTION_OPTIONS = {
  ...HARNESS_OPTIONS,
  session: { multiple: true, type: "string" },
} as const;
export const START_OPTIONS = {
  ...SELECTION_OPTIONS,
  lead: { type: "boolean" },
  trust: { multiple: true, type: "string" },
} as const;
const SELECT_OPTIONS = { ...SELECTION_OPTIONS, all: { type: "boolean" } } as const;
export const STOP_OPTIONS = { ...SELECT_OPTIONS, now: { type: "boolean" } } as const;
export const REGROUP_OPTIONS = { ...SELECT_OPTIONS, "when-idle": { type: "boolean" } } as const;
export const INSTRUCT_OPTIONS = SELECT_OPTIONS;
export const OBSERVE_OPTIONS = { pane: { type: "string" } } as const;
