#!/usr/bin/env node
// The bundled dist/cli.js entry point.
import { fileURLToPath, pathToFileURL } from "node:url";

import { main, pinnedCli } from "./cli.ts";
import { EXIT_INVALID } from "./core/cli/io.ts";
import { errorMessage } from "./core/errors.ts";

const entry = fileURLToPath(import.meta.url);
const argv = process.argv.slice(2);
// A package failure must not fall through to the calling copy.
let pinned: string | undefined;
let failed = false;
try {
  pinned = pinnedCli({ cwd: process.cwd(), entry, env: process.env }, argv);
} catch (error) {
  process.stderr.write(`coordination-kit: ${errorMessage(error)}\n`);
  process.exitCode = EXIT_INVALID;
  failed = true;
}

if (!failed) {
  if (pinned === undefined) {
    process.stdout.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") {
        throw error;
      }
    });
    process.exitCode = await main(
      {
        cwd: process.cwd(),
        entry,
        env: process.env,
        err: (text) => process.stderr.write(text),
        out: (text) => process.stdout.write(text),
      },
      argv,
    );
  } else {
    // The project's own copy runs in this process, with the same arguments and streams.
    // eslint-disable-next-line no-restricted-syntax -- the path is known only at run time
    await import(pathToFileURL(pinned).href);
  }
}
