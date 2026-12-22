import assert from "node:assert/strict";

import { parseCommandLine } from "../command-line.ts";
import type { Ports, Request } from "../types.ts";

/** The request of a command line that is not one for help. */
export function parseCommand(argv: string[]): Request {
  const invocation = parseCommandLine(argv);
  assert.ok(invocation.kind === "command");
  return invocation.request;
}

/** RUN as a function of the arguments that follow PREFIX on the command line, with a JSON report. */
export const command =
  <R>(run: (ports: Ports, request: Request) => R, ...prefix: string[]) =>
  (ports: Ports, argv: string[]): R =>
    run(ports, parseCommand([...prefix, "--format", "json", ...argv]));
