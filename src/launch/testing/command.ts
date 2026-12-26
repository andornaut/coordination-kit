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
      // The registry's key of a session, which no command takes: a role here can have two sessions
      // on one harness.
      name: { type: "string", multiple: true },
      now: { type: "boolean" },
      pane: { type: "string" },
      trust: { type: "string", multiple: true },
    },
  });
  const { all = false, harness, name = [], now = false, pane = "", trust = [] } = values;
  return {
    root,
    addresses: positionals,
    names: name,
    ...(harness === undefined ? {} : { harness: harness as Harness }),
    trust,
    all,
    now,
    pane,
  };
}

/** The report of a command as its JSON has it, and its exit code. */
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
    return { code: report.ok ? 0 : 1, report };
  };
