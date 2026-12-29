#!/usr/bin/env node
// The bundled dist/cli.js entry point.
import { fileURLToPath, pathToFileURL } from "node:url";

import { type Handover, main, pinnedCli } from "./cli.ts";
import { EXIT_INVALID } from "./core/cli/io.ts";
import { searchPath } from "./core/cli/searchPath.ts";
import { errorMessage } from "./core/errors.ts";

/** Where the first copy leaves its result for the next. The environment would pass it to child processes. */
const HANDOVER = Symbol.for("coordination-kit.workspace");
const handovers = globalThis as { [HANDOVER]?: Handover };
const received = handovers[HANDOVER];
/** The older copy `by` looked for the workspace again, and gave the command to this one. */
const handedBack = ({ pinned: by, root }: Handover): string =>
  `${by} is an older copy, which handed the command on to ${entry}: upgrade Coordination Kit in ${root}`;

process.env.PATH = searchPath(process.env.PATH);
const entry = fileURLToPath(import.meta.url);
const argv = process.argv.slice(2);
// A package failure must not fall through to the calling copy.
let next: Handover | undefined;
let failed = false;
try {
  if (received === undefined) {
    next = pinnedCli({ cwd: process.cwd(), entry, env: process.env }, argv);
  } else if (received.pinned !== entry) {
    throw new Error(handedBack(received));
  }
} catch (error) {
  process.stderr.write(`coordination-kit: ${errorMessage(error)}\n`);
  process.exitCode = EXIT_INVALID;
  failed = true;
}

if (!failed) {
  if (next === undefined) {
    let unwritten = false;
    process.stdout.on("error", ({ code: cause, message }: NodeJS.ErrnoException) => {
      // A reader such as `head` has all that it wants.
      if (cause === "EPIPE" || unwritten) {
        return;
      }
      unwritten = true;
      process.exitCode = EXIT_INVALID;
      process.stderr.write(
        `coordination-kit: the output could not be written (${cause ?? message})\n`,
      );
    });
    // Nothing is left to report it on.
    process.stderr.on("error", () => undefined);
    const code = await main(
      {
        cwd: process.cwd(),
        entry,
        env: process.env,
        err: (text) => process.stderr.write(text),
        ...(received === undefined ? {} : { found: received }),
        out: (text) => process.stdout.write(text),
      },
      argv,
    );
    process.exitCode = unwritten ? EXIT_INVALID : code;
  } else {
    const handover = next;
    handovers[HANDOVER] = handover;
    // Every copy sets the exit code once it ran the command. Without one, it handed the command back to
    // this copy, which is loaded and does not run again.
    process.on("exit", (code) => {
      if (process.exitCode === undefined && (code === 0 || code === 13)) {
        process.stderr.write(`coordination-kit: ${handedBack(handover)}\n`);
        process.exitCode = EXIT_INVALID;
      }
    });
    // The project's own copy runs in this process, with the same arguments and streams. It is not awaited:
    // an older copy that imports this one would wait for it forever.
    // eslint-disable-next-line no-restricted-syntax -- the path is known only at run time
    void import(pathToFileURL(handover.pinned).href);
  }
}
