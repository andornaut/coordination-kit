// The part of `check` that concerns sessions and delivery. It reads files only: no process, pane or
// store.
import type { LaunchConfig } from "../core/configuration/launch.ts";
import { claudeLaunchProblems } from "./claude/launch.ts";
import type { CrewEntry, SessionEntry } from "./coordination.ts";
import { deliveryCheck, deliverySources, notifyProblems } from "./delivery/deliveryRunner.ts";
import { deliveryKitProblem } from "./delivery/installedKits.ts";
import { type Problem, problem } from "./problems.ts";
import type { SystemPorts } from "./types.ts";
import { workspaceSettings } from "./workspaceSettings.ts";

/** What `check` knows of a root: its apps by ID, crews by address and sessions by name. */
export interface CheckedCrews {
  root: string;
  apps: object;
  crews: Record<string, Pick<CrewEntry, "cwd">>;
  sessions: Record<string, Pick<SessionEntry, "claudeLaunchCwd" | "crew" | "cwd" | "harness">>;
}

/**
 * The problems and warnings of the settings LAUNCH: what the Claude sessions need to launch, the notify
 * addresses, and when delivery is configured, Delivery Kit's version and its own `check`.
 */
export function checkSessions(
  ports: Pick<SystemPorts, "dk" | "env">,
  crewList: CheckedCrews,
  launch: LaunchConfig,
): { problems: Problem[]; warnings: Problem[] } {
  const { root, sessions } = crewList;
  const settings = workspaceSettings(root, launch);
  const problems = [
    ...claudeLaunchProblems(settings, root, Object.values(sessions), ports.env ?? process.env),
    ...notifyProblems(crewList, settings.deliveryNotify),
  ];
  const configuredBy = deliverySources(root, crewList, settings);
  const kit = deliveryKitProblem(root, configuredBy);
  if (kit !== null || !configuredBy.length) {
    return { problems: [...problems, ...(kit === null ? [] : [kit])], warnings: [] };
  }
  const delivery = deliveryCheck(ports, root);
  if ("error" in delivery) {
    const failed = `check failed: ${delivery.error}`;
    return {
      problems: [...problems, problem("delivery-check-failed", failed, "delivery-kit")],
      warnings: [],
    };
  }
  const named = (found: Problem): Problem => ({ subject: "delivery-kit", ...found });
  return {
    problems: [...problems, ...delivery.problems.map(named)],
    warnings: delivery.warnings.map(named),
  };
}
