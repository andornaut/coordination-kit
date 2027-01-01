// The part of `check` that concerns sessions and delivery. It reads files only: no process, pane or
// store.
import { accessSync, constants } from "node:fs";
import { join } from "node:path";

import type { WorkspaceConfig } from "../core/configuration/layout.ts";
import { errorMessage } from "../core/errors.ts";
import { claudeLaunchProblems } from "./claude/launch.ts";
import type { RoleEntry, SessionEntry } from "./coordination.ts";
import { deliveryCheck, deliverySources, notifyProblems } from "./delivery/deliveryRunner.ts";
import { deliveryKitProblem } from "./delivery/installedKits.ts";
import { type Problem, problem } from "./problems.ts";
import type { Env, SystemPorts } from "./types.ts";
import { workspaceSettings } from "./workspaceSettings.ts";

/** What `check` knows of a root: its projects by ID, roles by address and sessions by name. */
interface CheckedWorkspace {
  root: string;
  projects: object;
  roles: Record<string, Pick<RoleEntry, "cwd">>;
  sessions: Record<string, Pick<SessionEntry, "address" | "cwd" | "harness">>;
}

/** Whether the PATH of ENV has the command NAME. */
const hasCommand = ({ PATH = "" }: Env, name: string): boolean =>
  PATH.split(":").some((directory) => {
    try {
      accessSync(join(directory, name), constants.X_OK);
      return directory !== "";
    } catch {
      return false;
    }
  });

/** A warning when HARNESSES, those of the sessions and settings, need a tmux that is not there. */
const tmuxWarnings = (env: Env, harnesses: string[]): Problem[] =>
  harnesses.every((harness) => harness === "pi-roam") || hasCommand(env, "tmux")
    ? []
    : [
        problem(
          "tmux-unavailable",
          "tmux is not on the PATH, and session start runs every harness but Pi Roam in it: install tmux",
          "tmux",
        ),
      ];

/**
 * The problems and warnings of session launch and configured delivery: what the Claude sessions need,
 * the notify addresses, Delivery Kit's version and its own `check`.
 */
export function checkSessions(
  ports: Pick<SystemPorts, "dk" | "env">,
  sessionList: CheckedWorkspace,
  config: WorkspaceConfig,
): { problems: Problem[]; warnings: Problem[] } {
  const { root, sessions } = sessionList;
  const settings = workspaceSettings(root, config);
  const env = ports.env ?? process.env;
  const warnings = tmuxWarnings(env, [
    ...Object.values(sessions).map(({ harness }) => harness),
    ...Object.keys(config.launch.harnesses ?? {}),
  ]);
  const problems = [
    ...claudeLaunchProblems(settings, root, Object.values(sessions), env),
    ...notifyProblems(sessionList, settings.deliveryNotify),
  ];
  const kit = deliveryKitProblem(root);
  const isConfigured = deliverySources(root, sessionList, settings).length > 0;
  // Without delivery only an installed Delivery Kit that does not fit is a problem.
  if (!isConfigured && (kit === null || kit.code === "kit-missing")) {
    return { problems, warnings };
  }
  if (kit !== null) {
    return { problems: [...problems, kit], warnings };
  }
  const named = (found: Problem): Problem => ({ subject: "delivery-kit", ...found });
  try {
    const delivery = deliveryCheck(ports, root);
    return {
      problems: [...problems, ...delivery.problems.map(named)],
      warnings: [...warnings, ...delivery.warnings.map(named)],
    };
  } catch (error) {
    const failed = `check failed: ${errorMessage(error)}`;
    return {
      problems: [...problems, problem("delivery-check-failed", failed, "delivery-kit")],
      warnings,
    };
  }
}
