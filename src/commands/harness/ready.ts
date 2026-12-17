// Readiness probes send nothing and change no registry or activation state.

import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, type Handler, type Io } from "../../core/cli/io.ts";
import { formSynopsis, usageText } from "../../core/cli/usage.ts";
import { type Layout, loadLayout } from "../../core/configuration/layout.ts";
import { pyJsonDumps } from "../../core/encoding/pyjson.ts";
import { resolveRole } from "../../registry/resolve.ts";
import type { Harness, Registry } from "../../registry/schema.ts";
import { readRegistry } from "../../registry/store.ts";
import {
  effectiveReadiness,
  harnessReadiness,
  type ReadinessScope,
} from "../../review/readiness.ts";
import { errorMessage, parseOptions, Usage } from "../args.ts";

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
        : { ...scope, roles: scope.roles.map((name) => resolveRole(registry, name)) };
    report =
      harness === "mixed"
        ? await effectiveReadiness(io.env, layout, registry, selected)
        : await harnessReadiness(io.env, layout, registry, harness, selected);
  } catch (error) {
    io.err(`coordination-kit: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
  if (report.harness === "mixed") {
    io.out(`${pyJsonDumps(report)}\n`);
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
          ["role", row.role],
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

export const HARNESS_READY_OPTIONS = {
  app: { multiple: true, type: "string" },
  harness: { type: "string" },
  role: { multiple: true, type: "string" },
} as const;

export const HARNESS_READY_SPEC = {
  forms: [["harness?", "app?", "role?"]],
  group: "harness",
  options: HARNESS_READY_OPTIONS,
  summary: "probe the requested or effective harness without sending or activating",
  values: { app: "ID", harness: "claude|codex", role: "ROLE" },
} as const;

export const harnessReady: Handler = (io, root, args) => {
  const command = "harness ready";
  let values;
  try {
    ({ values } = parseOptions(HARNESS_READY_OPTIONS, args));
    if (values.harness !== undefined && values.harness !== "claude" && values.harness !== "codex") {
      throw new Usage("--harness must be claude or codex");
    }
  } catch (error) {
    const usage = usageText("coordination-kit", formSynopsis({}, command, HARNESS_READY_SPEC));
    io.err(`coordination-kit: ${errorMessage(error)}\n${usage}\n`);
    return EXIT_USAGE;
  }
  const { app, harness, role } = values;
  const scope =
    app === undefined && role === undefined
      ? undefined
      : {
          ...(app === undefined ? {} : { apps: app }),
          ...(role === undefined ? {} : { roles: role }),
        };
  return readiness(io, root, harness ?? "mixed", scope);
};
