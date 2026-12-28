// The options of the commands that start, stop and observe sessions.
import { HARNESS_OPTIONS } from "../args.ts";

export const START_OPTIONS = {
  ...HARNESS_OPTIONS,
  effort: { type: "string" },
  lead: { type: "boolean" },
  model: { type: "string" },
  reassign: { type: "boolean" },
  task: { type: "string" },
  "task-file": { type: "string" },
  trust: { multiple: true, type: "string" },
  work: { type: "string" },
} as const;
const SELECT_OPTIONS = { ...HARNESS_OPTIONS, all: { type: "boolean" } } as const;
export const STOP_OPTIONS = { ...SELECT_OPTIONS, now: { type: "boolean" } } as const;
export const REGROUP_OPTIONS = SELECT_OPTIONS;
export const INSTRUCT_OPTIONS = SELECT_OPTIONS;
export const OBSERVE_OPTIONS = { pane: { type: "string" } } as const;
