// `check [ADDRESS...]`: read-only configuration check. It validates workspace-kit.json, the kits
// installed at the workspace root, the selected crews' working directories, what the selected Claude
// sessions need to launch, and the notify addresses, then runs `coordination-kit check` and, when delivery
// is configured, `delivery-kit check --root ROOT`, and lists their problems and warnings.
// It reads no runtime state: no process, pane, conversation or Coordination Kit store.
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { claudeLaunchProblems } from "./claude-launch.ts";
import { EXIT_OK, EXIT_PROBLEMS, workspaceRoot } from "./command-line.ts";
import {
  coordinationCheck,
  readCrewList,
  selectedCrews,
  selectedSessions,
  sessionEntry,
} from "./coordination-cli.ts";
import { deliveryCheck, deliverySources, notifyProblems } from "./delivery-runner.ts";
import { kitProblems, kitVersions } from "./installed-kits.ts";
import { type Problem, problem, type ProblemCode } from "./problems.ts";
import { Refusal } from "./refusal.ts";
import { printReport } from "./report.ts";
import type { Ports, Request, WorkspaceSettings } from "./types.ts";
import { errorMessage } from "./values.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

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
    () =>
      ports.readWorkspaceSettings
        ? ports.readWorkspaceSettings(root)
        : readWorkspaceSettings(root, ports.readFile),
  );
  const crewList = attempt("crew-list-unavailable", "coordination-kit", () =>
    readCrewList(ports, root),
  );
  if (crewList) {
    for (const { address, cwd } of selectedCrews(crewList, request)) {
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
          selectedSessions(crewList, request).map((name) => sessionEntry(crewList, name)),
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
  // A kit that is not installed or unreadable already is a problem.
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
    schema: 3,
    ok: !problems.length,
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
