// `check [ADDRESS...]`: read-only configuration check. It validates workspace-kit.json, the kits
// installed at the workspace root, the selected roles' session names and working directories, and
// the notify addresses, then runs `coordination-kit check` and, unless delivery.managed is false,
// `delivery-kit check --root ROOT`, and lists their problems and warnings. It reads no runtime
// state: no process, pane, conversation or Coordination Kit store.
import { existsSync } from "node:fs";

import { claudeLaunchProblems } from "./claude-launch.ts";
import { EXIT_OK, EXIT_PROBLEMS, helpText, parseCommand, workspaceRoot } from "./command-line.ts";
import {
  coordinationCheck,
  errorMessage,
  readRoleList,
  resolveAddresses,
  roleEntry,
} from "./coordination-cli.ts";
import { deliveryCheck, notifyProblems } from "./delivery-runner.ts";
import { kitProblems, kitVersions } from "./installed-kits.ts";
import { type Problem, problem, type ProblemCode } from "./problems.ts";
import { Refusal } from "./refusal.ts";
import { sessionName } from "./session-plan.ts";
import type { Ports, Request, RoleList, SessionSettings, WorkspaceSettings } from "./types.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

/**
 * Problems with the selected roles' sessions: two roles whose derived session names collide in
 * one tmux session, and a role whose working directory is missing.
 */
export function sessionProblems(
  settings: SessionSettings,
  roleList: RoleList,
  roles: string[],
): Problem[] {
  const problems: Problem[] = [];
  const { tmuxSessionSuffix } = settings;
  const targets = new Map<string, string>();
  for (const role of roles) {
    const entry = roleEntry(roleList, role);
    const target = `${entry.harness}-${tmuxSessionSuffix}:${sessionName(entry)}`;
    const other = targets.get(target);
    if (other === undefined) {
      targets.set(target, role);
    } else {
      problems.push(
        problem(
          "session-name-collision",
          `${other} and ${role} both use the tmux window ${target}`,
          role,
        ),
      );
    }
  }
  for (const role of roles) {
    const { cwd } = roleEntry(roleList, role);
    if (!existsSync(cwd)) {
      problems.push(
        problem("working-directory-missing", `${role}: working directory missing: ${cwd}`, role),
      );
    }
  }
  return problems;
}

export function main(ports: Ports = {}, argv: string[] = process.argv.slice(2)): number {
  const request = parseCommand(["check", ...argv]);
  if (request.help) {
    (ports.output ?? console.log)(helpText("check"));
    return EXIT_OK;
  }
  return runCheck(ports, request);
}

/** Run a parsed `check`: print its report and return 1 when it lists problems. */
export function runCheck(ports: Ports, request: Request): number {
  const output = ports.output ?? console.log;
  const root = workspaceRoot(ports.env ?? process.env, request);
  const problems: Problem[] = [];
  // A refusal, such as a missing workspace-kit.json, stops the check; any other failure is a problem.
  const attempt = <T>(code: ProblemCode, action: () => T): T | null => {
    try {
      return action();
    } catch (error) {
      if (error instanceof Refusal) {
        throw error;
      }
      problems.push(problem(code, errorMessage(error)));
      return null;
    }
  };
  const settings: WorkspaceSettings | null = attempt("settings-invalid", () =>
    ports.readWorkspaceSettings
      ? ports.readWorkspaceSettings(root)
      : readWorkspaceSettings(root, ports.readFile),
  );
  const roleList = attempt("role-list-unavailable", () => readRoleList(ports, root));
  if (roleList) {
    const roles = request.addresses.length
      ? resolveAddresses(roleList, request.addresses)
      : Object.keys(roleList.roles).sort();
    if (settings) {
      problems.push(...sessionProblems(settings, roleList, roles));
      problems.push(
        ...claudeLaunchProblems(
          settings,
          root,
          roles.map((role) => roleEntry(roleList, role)),
          ports.env ?? process.env,
        ),
      );
      problems.push(...notifyProblems(roleList, settings.deliveryNotify));
    }
  }
  const kits = kitVersions(root);
  problems.push(...kitProblems(kits));
  const coordination = coordinationCheck(ports, root);
  const warnings: Problem[] = [];
  if ("error" in coordination) {
    problems.push(
      problem("coordination-check-failed", `coordination-kit check failed: ${coordination.error}`),
    );
  } else {
    problems.push(...coordination.problems);
    warnings.push(...coordination.warnings);
  }
  // A workspace that does not manage its runner may have no delivery app, which Delivery Kit
  // reports as a problem. Unreadable settings still run the check.
  const delivery = settings?.deliveryManaged === false ? null : deliveryCheck(ports, root);
  if (delivery && "error" in delivery) {
    problems.push(problem("delivery-check-failed", `delivery-kit check failed: ${delivery.error}`));
  } else if (delivery) {
    problems.push(...delivery.problems);
    warnings.push(...delivery.warnings);
  }
  output(
    JSON.stringify(
      {
        schema: 2,
        ok: !problems.length,
        revision: roleList?.revision ?? null,
        kits,
        coordination: { check: coordination },
        delivery: {
          managed: settings?.deliveryManaged ?? null,
          check: delivery && !("error" in delivery) ? delivery.report : delivery,
        },
        problems,
        warnings,
      },
      null,
      2,
    ),
  );
  return problems.length ? EXIT_PROBLEMS : EXIT_OK;
}
