// `check [ADDRESS...]`: read-only configuration check. It validates workspace-kit.json, the role
// catalog, the kits installed at the workspace root, the window map and the notify addresses, then
// runs `coordination-kit check` and `delivery-kit check --root ROOT`. It inspects no process, pane
// or conversation.
import { EXIT_OK, EXIT_PROBLEMS, helpText, parseCommand, workspaceRoot } from "./command-line.ts";
import {
  coordinationCheck,
  errorMessage,
  readRoleList,
  resolveAddresses,
} from "./coordination-cli.ts";
import { assertNotifyAddresses, deliveryCheck } from "./delivery-runner.ts";
import { assertOrdinaryWorkspace } from "./retired-admission.ts";
import { loadCatalog } from "./role-catalog.ts";
import { kitProblems, kitVersions } from "./role-tools.ts";
import type { Ports, RoleList, WorkspaceSettings } from "./types.ts";
import { ConfigMissing, readWorkspaceSettings } from "./workspace-settings.ts";

/** Problems with sessions.windows: one window per selected role and none for unknown roles. */
export function windowProblems(roleList: RoleList, roles: string[], windows: object): string[] {
  const problems = Object.keys(windows)
    .filter((role) => !Object.hasOwn(roleList.roles, role))
    .sort()
    .map((role) => `sessions.windows names an unregistered role: ${role}`);
  for (const role of roles) {
    if (!Object.hasOwn(windows, role)) {
      problems.push(`sessions.windows has no window for ${role}`);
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
  assertOrdinaryWorkspace(root);
  const problems: string[] = [];
  // A missing workspace-kit.json stops the check; any other failure is a problem.
  const attempt = <T>(action: () => T): T | null => {
    try {
      return action();
    } catch (error) {
      if (error instanceof ConfigMissing) {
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
  attempt(() => loadCatalog(root));
  const roleList = attempt(() => readRoleList(ports, root));
  if (roleList) {
    const roles = request.addresses.length
      ? resolveAddresses(roleList, request.addresses)
      : Object.keys(roleList.roles).sort();
    if (settings) {
      problems.push(...windowProblems(roleList, roles, settings.sessions.windows ?? {}));
      attempt(() => assertNotifyAddresses(roleList, settings.deliveryNotify));
    }
  }
  const kits = kitVersions(root);
  problems.push(...kitProblems(kits));
  const coordination = coordinationCheck(ports, root);
  if (coordination.error) {
    problems.push(`coordination-kit check failed: ${String(coordination.error)}`);
  } else if (!coordination.ok) {
    problems.push("coordination-kit check reported problems");
  }
  const delivery = deliveryCheck(ports, root);
  if (delivery.error) {
    problems.push(`delivery-kit check failed: ${String(delivery.error)}`);
  } else if (!delivery.ok) {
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
        delivery: { startup: settings?.deliveryStartup ?? null, check: delivery },
        problems,
      },
      null,
      2,
    ),
  );
  return problems.length ? EXIT_PROBLEMS : EXIT_OK;
}
