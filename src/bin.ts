#!/usr/bin/env node
// The workspace-kit executable: run the CLI with this process's arguments and streams.
import { fileURLToPath } from "node:url";

import { main } from "./cli.ts";

process.exitCode = await main(process.argv.slice(2), fileURLToPath(import.meta.url));
