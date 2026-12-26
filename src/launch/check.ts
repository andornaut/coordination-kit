// The part of `check` that concerns sessions and delivery. It reads files only: no process, pane or
// store.
import type { WorkspaceConfig } from "../core/configuration/config.ts";
import { claudeLaunchProblems } from "./claude/launch.ts";
import type { RoleEntry, SessionEntry } from "./coordination.ts";
import { deliveryCheck, notifyProblems } from "./delivery/deliveryRunner.ts";
import { deliveryKitProblem } from "./delivery/installedKits.ts";
import { type Problem, problem } from "./problems.ts";
import type { SystemPorts } from "./types.ts";
import { workspaceSettings } from "./workspaceSettings.ts";

/** What `check` knows of a root: its projects by ID, roles by address and sessions by name. */
export interface CheckedWorkspace {
  root: string;
  projects: object;
  roles: Record<string, Pick<RoleEntry, "cwd">>;
  sessions: Record<string, Pick<SessionEntry, "claudeLaunchCwd" | "address" | "cwd" | "harness">>;
}

/**
 * The problems and warnings of the `launch` settings of CONFIG: what the Claude sessions need to launch, and
 * with `delivery` set, the notify addresses, Delivery Kit's version and its own `check`.
 */
export function checkSessions(
  ports: Pick<SystemPorts, "dk" | "env">,
  sessionList: CheckedWorkspace,
  config: WorkspaceConfig,
): { problems: Problem[]; warnings: Problem[] } {
  const { root, sessions } = sessionList;
  const settings = workspaceSettings(root, config);
  const problems = [
    ...claudeLaunchProblems(settings, root, Object.values(sessions), ports.env ?? process.env),
    ...notifyProblems(sessionList, settings.deliveryNotify),
  ];
  if (!settings.deliveryManaged && !settings.deliveryNotify.length) {
    return { problems, warnings: [] };
  }
  const kit = deliveryKitProblem(root);
  if (kit !== null) {
    return { problems: [...problems, kit], warnings: [] };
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
