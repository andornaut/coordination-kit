// `check [ADDRESS...]`: read-only configuration check. It validates workspace-kit.json, the kits
// installed at the workspace root, the selected roles' session names and worktrees, and the
// notify addresses, then runs `coordination-kit check` and, unless delivery.managed is false,
// `delivery-kit check --root ROOT`. It reads processes only to find wake channels older than the
// installed Coordination Kit, and inspects no pane or conversation.
import { existsSync } from "node:fs";

import { EXIT_OK, EXIT_PROBLEMS, helpText, parseCommand, workspaceRoot } from "./command-line.ts";
import {
  coordinationCheck,
  errorMessage,
  readRoleList,
  resolveAddresses,
  roleEntry,
} from "./coordination-cli.ts";
import { assertNotifyAddresses, deliveryCheck } from "./delivery-runner.ts";
import { coordinationInstalledAt, kitProblems, kitVersions } from "./installed-kits.ts";
import { Refusal } from "./refusal.ts";
import { processes, staleChannelProblems } from "./session-observation.ts";
import { sessionName } from "./session-plan.ts";
import type { Ports, RoleList, SessionSettings, WorkspaceSettings } from "./types.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

/**
 * Problems with the selected roles' sessions: two roles whose derived session names collide in
 * one tmux session, and a role whose worktree is missing. `start` creates a missing worktree;
 * `check` only reports it.
 */
export function sessionProblems(
  settings: SessionSettings,
  roleList: RoleList,
  roles: string[],
): string[] {
  const problems: string[] = [];
  const namespace = settings.tmux.namespace;
  const targets = new Map<string, string>();
  for (const role of roles) {
    const entry = roleEntry(roleList, role);
    const target = `${entry.harness}-${namespace}:${sessionName(entry)}`;
    const other = targets.get(target);
    if (other === undefined) {
      targets.set(target, role);
    } else {
      problems.push(`${other} and ${role} both use the tmux window ${target}`);
    }
  }
  for (const role of roles) {
    const { worktree } = roleEntry(roleList, role);
    if (!existsSync(worktree)) {
      problems.push(`${role}: worktree missing: ${worktree}; start creates it`);
    }
  }
  return problems;
}

export function main(ports: Ports = {}, argv: string[] = process.argv.slice(2)): number {
  const request = parseCommand(["check", ...argv]);
  const output = ports.output ?? console.log;
  if (request.help) {
    output(helpText("check"));
    return EXIT_OK;
  }
  const root = workspaceRoot(ports.env ?? process.env, request);
  const problems: string[] = [];
  // A refusal, such as a missing workspace-kit.json, stops the check; any other failure is a problem.
  const attempt = <T>(action: () => T): T | null => {
    try {
      return action();
    } catch (error) {
      if (error instanceof Refusal) {
        throw error;
      }
      problems.push(errorMessage(error));
      return null;
    }
  };
  const settings: WorkspaceSettings | null = attempt(() =>
    ports.readWorkspaceSettings
      ? ports.readWorkspaceSettings(root)
      : readWorkspaceSettings(root, ports.readFile),
  );
  const roleList = attempt(() => readRoleList(ports, root));
  if (roleList) {
    const roles = request.addresses.length
      ? resolveAddresses(roleList, request.addresses)
      : Object.keys(roleList.roles).sort();
    if (settings) {
      attempt(() => problems.push(...sessionProblems(settings, roleList, roles)));
      attempt(() => assertNotifyAddresses(roleList, settings.deliveryNotify));
    }
    attempt(() => {
      const installedAt = coordinationInstalledAt(root);
      if (installedAt !== null) {
        const all = (ports.processes ?? (() => processes("/proc", roleList.codexControlSocket)))();
        problems.push(...staleChannelProblems(roleList, roles, all, installedAt));
      }
    });
  }
  const kits = kitVersions(root);
  problems.push(...kitProblems(kits));
  const coordination = coordinationCheck(ports, root);
  if (coordination.error) {
    problems.push(`coordination-kit check failed: ${String(coordination.error)}`);
  } else if (!coordination.ok) {
    problems.push("coordination-kit check reported problems");
  }
  // A workspace that does not manage its runner may have no delivery app, which Delivery Kit
  // reports as a problem. Unreadable settings still run the check.
  const delivery = settings?.deliveryManaged === false ? null : deliveryCheck(ports, root);
  if (delivery?.error) {
    problems.push(`delivery-kit check failed: ${String(delivery.error)}`);
  } else if (delivery && !delivery.ok) {
    problems.push("delivery-kit check reported problems");
  }
  output(
    JSON.stringify(
      {
        schema: 1,
        ok: !problems.length,
        revision: roleList?.revision ?? null,
        kits,
        coordination: { check: coordination },
        delivery: { managed: settings?.deliveryManaged ?? null, check: delivery },
        problems,
      },
      null,
      2,
    ),
  );
  return problems.length ? EXIT_PROBLEMS : EXIT_OK;
}
