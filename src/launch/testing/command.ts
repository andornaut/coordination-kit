import { parseArgs } from "node:util";

import type { Harness } from "../../registry/schema.ts";
import type { Ports } from "../types.ts";

/** Every field of a request; each command reads its own. */
export interface AnyRequest {
  root: string;
  addresses: string[];
  names: string[];
  harness?: Harness;
  trust: string[];
  all: boolean;
  now: boolean;
  whenIdle: boolean;
  pane: string;
}

/** The request of the arguments ARGS for the root at ROOT. */
export function request(root: string, args: string[] = []): AnyRequest {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    args,
    options: {
      all: { type: "boolean" },
      harness: { type: "string" },
      now: { type: "boolean" },
      pane: { type: "string" },
      session: { type: "string", multiple: true },
      trust: { type: "string", multiple: true },
      "when-idle": { type: "boolean" },
    },
  });
  const { all = false, harness, now = false, pane = "", session = [], trust = [] } = values;
  return {
    root,
    addresses: positionals,
    names: session,
    ...(harness === undefined ? {} : { harness: harness as Harness }),
    trust,
    all,
    now,
    whenIdle: values["when-idle"] ?? false,
    pane,
  };
}

/** The report of a command as its JSON has it, and its exit code: of a status, whether it is complete. */
export interface Outcome {
  code: number;
  report: any;
}

/** RUN as a function of the root and the arguments that follow PREFIX. */
export const command =
  (run: (ports: Ports, request: AnyRequest) => Promise<object>, ...prefix: string[]) =>
  async (ports: Ports, root: string, args: string[]): Promise<Outcome> => {
    const report = JSON.parse(
      JSON.stringify(await run(ports, request(root, [...prefix, ...args]))),
    );
    return { code: (report.complete ?? report.ok) ? 0 : 1, report };
  };
