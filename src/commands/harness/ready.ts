// Readiness probes send nothing and change no registry or activation state.

import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, type Handler, type Io } from "../../core/cli/io.ts";
import { type Layout, loadLayout } from "../../core/configuration/layout.ts";
import { pyJsonDumps } from "../../core/encoding/pyjson.ts";
import { publicRoleName, resolvePublicRole } from "../../registry/resolve.ts";
import type { Harness, Registry } from "../../registry/schema.ts";
import { readRegistry } from "../../registry/store.ts";
import {
  effectiveReadiness,
  harnessReadiness,
  type ReadinessScope,
} from "../../review/readiness.ts";
import { errorMessage, parseOptions } from "../args.ts";
import { commandUsage, SPECS } from "../spec.ts";

async function readiness(
  io: Io,
  root: string,
  harness: Harness | "mixed",
  scope?: ReadinessScope,
): Promise<number> {
  let layout: Layout;
  let registry: Registry;
  try {
    layout = loadLayout(root);
    registry = readRegistry(layout);
  } catch (error) {
    // A missing registry or an invalid layout means not ready, not a usage error.
    io.err(`coordination-kit: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
  let report;
  try {
    const selected =
      scope?.roles === undefined
        ? scope
        : { ...scope, roles: scope.roles.map((name) => resolvePublicRole(registry, name)) };
    report =
      harness === "mixed"
        ? await effectiveReadiness(io.env, layout, registry, selected)
        : await harnessReadiness(io.env, layout, registry, harness, selected);
  } catch (error) {
    io.err(`coordination-kit: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
  if (report.harness === "mixed") {
    io.out(
      `${pyJsonDumps({
        ...report,
        roles: report.roles.map((row) => ({ ...row, role: publicRoleName(registry, row.role) })),
      })}\n`,
    );
    return report.ready ? EXIT_OK : EXIT_INVALID;
  }
  const ordered = Object.fromEntries([
    ["harness", report.harness],
    [
      "adapter",
      Object.fromEntries([
        ["status", report.adapter.status],
        ["reason", report.adapter.reason],
      ]),
    ],
    [
      "roles",
      report.roles.map((row) =>
        Object.fromEntries([
          ["role", publicRoleName(registry, row.role)],
          ["conversation", row.conversation],
          ["status", row.status],
          ...(scope === undefined
            ? []
            : [
                ["current_harness", row.current_harness],
                ["probed_harness", row.probed_harness],
              ]),
        ]),
      ),
    ],
    ["ready", report.ready],
  ]);
  io.out(`${pyJsonDumps(ordered)}\n`);
  return report.ready ? EXIT_OK : EXIT_INVALID;
}

function ready(harness: Harness | "mixed"): Handler {
  return (io, root, args) => {
    const command =
      harness === "mixed" ? "harness ready" : harness === "claude" ? "claude ready" : "codex ready";
    let values;
    try {
      ({ values } = parseOptions(SPECS[command].options, args));
    } catch (error) {
      io.err(`coordination-kit: ${errorMessage(error)}\n${commandUsage(command)}\n`);
      return EXIT_USAGE;
    }
    const { app, role } = values;
    const scope =
      app === undefined && role === undefined
        ? undefined
        : {
            ...(app === undefined ? {} : { apps: app }),
            ...(role === undefined ? {} : { roles: role }),
          };
    return readiness(io, root, harness, scope);
  };
}

export const claudeReady = ready("claude");
export const codexReady = ready("codex");
export const harnessReady = ready("mixed");
