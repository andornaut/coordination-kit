import { EXIT_OK, UsageError, workspaceRoot } from "./command-line.ts";
import { ckJson, isHarness, isObject, readRoleList, resolveAddresses } from "./coordination-cli.ts";
import type { Ports, Request } from "./types.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

/** Open the explicitly authorized target-pull scope through the workspace's operator CLI. */
export function runHandoffOpen(ports: Ports, request: Request): number {
  if (!request.addresses.length || !isHarness(request.harness)) {
    throw new UsageError("handoff-open needs --harness HARNESS and ADDRESS...", "handoff-open");
  }
  const root = workspaceRoot(ports.env ?? process.env, request);
  readWorkspaceSettings(root, ports.readFile);
  const roles = resolveAddresses(readRoleList(ports, root), request.addresses);
  // Never let an empty scope become Coordination Kit's implicit all-roles selection.
  if (!roles.length) {
    throw new UsageError("handoff-open needs ADDRESS...", "handoff-open");
  }
  const receipt = ckJson(
    ports,
    root,
    ["handoff", "open", "--harness", request.harness, ...roles],
    true,
  );
  const handoff = isObject(receipt) && receipt.schema === 1 ? receipt.handoff : undefined;
  if (
    !isObject(handoff) ||
    typeof handoff.id !== "string" ||
    !handoff.id ||
    handoff.to !== request.harness ||
    handoff.state !== "preparing" ||
    !Array.isArray(handoff.scope) ||
    JSON.stringify([...handoff.scope].sort()) !== JSON.stringify(roles)
  ) {
    throw new Error("Coordination Kit did not confirm the exact handoff scope");
  }
  (ports.output ?? console.log)(JSON.stringify(receipt));
  return EXIT_OK;
}
