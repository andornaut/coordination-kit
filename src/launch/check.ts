// `check`: read-only configuration check. It validates workspace-kit.json, the kits installed at the
// workspace root, the crews' working directories, what the Claude sessions need to launch, and the notify
// addresses. It adds the problems and warnings of `coordination-kit check` and, when delivery is
// configured, of `delivery-kit check`. It reads no runtime state: no process, pane, conversation or
// Coordination Kit store.
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { claudeLaunchProblems } from "./claude/launch.ts";
import { EXIT_OK, EXIT_PROBLEMS, workspaceRoot } from "./commandLine.ts";
import { coordinationCheck, readCrewList } from "./coordinationCli.ts";
import { deliveryCheck, deliverySources, notifyProblems } from "./delivery/deliveryRunner.ts";
import { kitProblems, kitVersions } from "./delivery/installedKits.ts";
import { type Problem, problem, type ProblemCode } from "./problems.ts";
import { Refusal } from "./refusal.ts";
import { printReport } from "./report.ts";
import type { Ports, Request, WorkspaceSettings } from "./types.ts";
import { errorMessage } from "./values.ts";
import { readWorkspaceSettings } from "./workspaceSettings.ts";

/** Run a parsed `check`: print its report and return 1 when it lists problems. */
export function runCheck(ports: Ports, request: Request): number {
  const root = workspaceRoot(ports.env ?? process.env, request);
  const problems: Problem[] = [];
  // A missing workspace-kit.json stops the check; any other failure is a problem.
  const attempt = <T>(code: ProblemCode, subject: string, action: () => T): T | null => {
    try {
      return action();
    } catch (error) {
      if (error instanceof Refusal && error.code === "config-missing") {
        throw error;
      }
      problems.push(problem(code, errorMessage(error), subject));
      return null;
    }
  };
  const settings: WorkspaceSettings | null = attempt(
    "config-invalid",
    resolve(root, "workspace-kit.json"),
    () => readWorkspaceSettings(root),
  );
  const crewList = attempt("crew-list-unavailable", "coordination-kit", () =>
    readCrewList(ports, root),
  );
  if (crewList) {
    for (const { address, cwd } of Object.values(crewList.crews)) {
      if (!existsSync(cwd)) {
        const message = `working directory missing: ${cwd}`;
        problems.push(problem("working-directory-missing", message, address));
      }
    }
    if (settings) {
      problems.push(
        ...claudeLaunchProblems(
          settings,
          root,
          Object.values(crewList.sessions),
          ports.env ?? process.env,
        ),
        ...notifyProblems(crewList, settings.deliveryNotify),
      );
    }
  }
  const kits = kitVersions(root);
  const configuredBy = deliverySources(root, crewList, settings);
  problems.push(...kitProblems(kits, configuredBy));
  const coordination = coordinationCheck(ports, root);
  const warnings: Problem[] = [];
  if ("error" in coordination) {
    problems.push(
      problem(
        "coordination-check-failed",
        `check failed: ${coordination.error}`,
        "coordination-kit",
      ),
    );
  } else {
    problems.push(...coordination.problems);
    warnings.push(...coordination.warnings);
  }
  // A Delivery Kit that is missing or unreadable is a problem already.
  const delivery =
    configuredBy.length && kits.installed.deliveryKit !== null ? deliveryCheck(ports, root) : null;
  if (delivery && "error" in delivery) {
    problems.push(
      problem("delivery-check-failed", `check failed: ${delivery.error}`, "delivery-kit"),
    );
  } else if (delivery) {
    problems.push(...delivery.problems);
    warnings.push(...delivery.warnings);
  }
  printReport(ports, request, "answer", {
    schema: 4,
    revision: crewList?.revision ?? null,
    kits,
    coordination: { check: coordination },
    delivery: {
      managed: settings?.deliveryManaged ?? null,
      configuredBy,
      check: delivery && !("error" in delivery) ? delivery.report : delivery,
    },
    problems,
    warnings,
  });
  return problems.length ? EXIT_PROBLEMS : EXIT_OK;
}
