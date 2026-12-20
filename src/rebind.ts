import { resolve } from "node:path";

import { codexThreadGrouping } from "./codex-grouping.ts";
import { ownedCodexPaneHook, setCodexThreadShort } from "./codex-pane.ts";
import { codexThreadName } from "./codex-thread-name.ts";
import { codexTitleMatches, unnamedCodexTitle } from "./codex-title.ts";
import { EXIT_OK, EXIT_PROBLEMS, workspaceRoot } from "./command-line.ts";
import { ckJson, isObject, readRoleList, roleCheck, workspaceLayout } from "./coordination-cli.ts";
import { inspectPanes, processes, runTmux } from "./session-observation.ts";
import { managedCodexMarker, marker, sessionName } from "./session-plan.ts";
import { markPane, resumeLock } from "./sessions.ts";
import type { Pane, Ports, Request, RoleEntry, RoleList, WorkspaceSettings } from "./types.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

interface Observation {
  roles: RoleList;
  role: RoleEntry;
  pane: Pane;
  id: string;
  pid: number | undefined;
  valid: boolean;
}

function observe(
  ports: Ports,
  root: string,
  settings: WorkspaceSettings,
  paneId: string,
): Observation | null {
  const roles = readRoleList(ports, root);
  const socket = roles.codexControlSocket;
  const all = (ports.processes ?? (() => processes("/proc", socket)))();
  const panes = (ports.panes ?? inspectPanes)(all);
  const pane = panes.find((candidate) => candidate.pane === paneId);
  const role = pane?.role ? roles.roles[pane.role] : undefined;
  const id = role?.conversations.codex;
  if (
    !pane ||
    !role ||
    !id ||
    !pane.id ||
    role.harness !== "codex" ||
    pane.session !== `codex-${settings.tmuxSessionSuffix}` ||
    pane.name !== sessionName(role)
  ) {
    return null;
  }
  const lineage = new Set([id, ...(role.codexResetFrom ?? [])]);
  if (!lineage.has(pane.id) || !managedCodexMarker(pane, role.address, lineage)) {
    return null;
  }
  const [frontend] = pane.frontends;
  const owners = all.filter(
    (item) => item.harness === "codex" && typeof item.id === "string" && lineage.has(item.id),
  );
  const valid =
    !pane.dead &&
    Boolean(socket) &&
    pane.frontends.length === 1 &&
    owners.length === 1 &&
    typeof frontend?.id === "string" &&
    frontend.harness === "codex" &&
    lineage.has(frontend.id) &&
    frontend.pid === owners[0]?.pid &&
    frontend.cwd === role.cwd &&
    !frontend.unreadable &&
    frontend.remoteRequested === true &&
    frontend.threadTitleConfigured === true &&
    frontend.mode === settings.codex.mode &&
    !all.some((item) => item.harness === "codex" && item.unreadable && item.cwd === role.cwd);
  return { roles, role, pane, id, pid: frontend?.pid, valid };
}

function samePane(
  before: Observation,
  after: Observation | null,
  id: string,
): after is Observation {
  return (
    after !== null &&
    after.valid &&
    after.id === id &&
    after.role.address === before.role.address &&
    after.pane.pane === before.pane.pane &&
    after.pid === before.pid &&
    codexTitleMatches(after.pane.title, id)
  );
}

function verifiedCurrent(ports: Ports, root: string, observed: Observation): boolean {
  const check = roleCheck(ports, root, [observed.role.address]);
  return (
    check.passed &&
    check.report.revision === observed.roles.revision &&
    check.report.roles.some(
      (role) =>
        role.address === observed.role.address &&
        role.harness === "codex" &&
        role.conversation === observed.id,
    )
  );
}

/** Reconcile one exact WK-owned pane, triggered by its native title change. */
export async function runRebind(ports: Ports, request: Request): Promise<number> {
  const root = workspaceRoot(ports.env ?? process.env, request);
  const paneId = request.pane!;
  const tmux = ports.tmux ?? runTmux;
  const output = ports.output ?? console.log;
  let settings: WorkspaceSettings | undefined;
  let managed = false;
  const hide = () => {
    if (
      ownedCodexPaneHook(tmux, paneId, root) ||
      (managed && settings && observe(ports, root, settings, paneId))
    ) {
      setCodexThreadShort(tmux, paneId, null);
    }
  };
  const finish = (state: string, code: number, details = {}) => {
    output(JSON.stringify({ schema: 1, pane: paneId, state, ...details }));
    return code;
  };
  try {
    settings = (ports.readWorkspaceSettings ?? readWorkspaceSettings)(root);
    const selectedSettings = settings;
    const layout = workspaceLayout(readRoleList(ports, root));
    return await resumeLock(
      resolve(layout.stateDir, "workspace-lifecycle.lock"),
      () =>
        resumeLock(
          resolve(layout.stateDir, "session-resume.lock"),
          async () => {
            const original = observe(ports, root, selectedSettings, paneId);
            if (!original) {
              hide();
              return finish("unmanaged", EXIT_OK);
            }
            managed = true;
            if (!original.valid) {
              hide();
              return finish("unverified", EXIT_PROBLEMS);
            }
            let id = original.id;
            if (!codexTitleMatches(original.pane.title, id)) {
              hide();
              const candidate = unnamedCodexTitle(original.pane.title);
              if (!candidate || (original.role.codexResetFrom ?? []).includes(candidate)) {
                return finish("unverified", EXIT_PROBLEMS);
              }
              const receipt = ckJson(ports, root, [
                "role",
                "rebind",
                original.role.address,
                "--from",
                id,
                "--to",
                candidate,
              ]);
              if (
                !isObject(receipt) ||
                receipt.schema !== 1 ||
                receipt.harness !== "codex" ||
                receipt.role !== original.role.address ||
                receipt.conversation !== candidate ||
                typeof receipt.bound !== "boolean" ||
                receipt.duplicate === receipt.bound ||
                typeof receipt.duplicate !== "boolean" ||
                !isObject(receipt.registry) ||
                !Number.isSafeInteger(receipt.registry.revision) ||
                (receipt.bound &&
                  (!isObject(receipt.replaced) ||
                    receipt.replaced.from !== id ||
                    receipt.replaced.revision !== receipt.registry.revision))
              ) {
                throw new Error("Coordination Kit did not confirm the exact Codex rebind");
              }
              id = candidate;
            }
            const current = observe(ports, root, selectedSettings, paneId);
            if (!samePane(original, current, id) || !verifiedCurrent(ports, root, current)) {
              hide();
              return finish("unverified", EXIT_PROBLEMS);
            }
            if (!managedCodexMarker(current.pane, current.role.address, new Set([id]))) {
              markPane(
                {
                  role: current.role.address,
                  harness: "codex",
                  id,
                  cwd: current.role.cwd,
                  mode: selectedSettings.codex.mode,
                  pane: paneId,
                  marker: marker(current.roles.revision, current.role.address, "codex", id),
                },
                null,
                tmux,
              );
            }
            const name = ports.codexThreadName ?? codexThreadName;
            await name(current.roles.codexControlSocket!, id, sessionName(current.role), true);
            const verified = observe(ports, root, selectedSettings, paneId);
            if (
              !samePane(original, verified, id) ||
              !managedCodexMarker(verified.pane, verified.role.address, new Set([id])) ||
              !verifiedCurrent(ports, root, verified)
            ) {
              hide();
              return finish("unverified", EXIT_PROBLEMS);
            }
            setCodexThreadShort(tmux, paneId, id);
            const nativeCwd = verified.role.codexNativeCwd;
            const verifyBinding = () => {
              const latest = observe(ports, root, selectedSettings, paneId);
              if (
                !samePane(original, latest, id) ||
                latest.role.codexNativeCwd !== nativeCwd ||
                !verifiedCurrent(ports, root, latest)
              ) {
                throw new Error("Exact live Codex binding changed during grouping");
              }
            };
            const groupingStatus = nativeCwd
              ? await (ports.codexThreadGrouping ?? codexThreadGrouping)(
                  verified.roles.codexControlSocket!,
                  { threadId: id, cwd: verified.role.cwd, nativeCwd },
                  verifyBinding,
                )
              : undefined;
            return finish(id === original.id ? "verified" : "rebound", EXIT_OK, {
              role: current.role.address,
              conversation: id,
              ...(groupingStatus ? { groupingStatus } : {}),
            });
          },
          30,
        ),
      30,
    );
  } catch (error) {
    try {
      hide();
    } catch {
      /* A missing pane has no tail to clear. Preserve the original failure. */
    }
    throw error;
  }
}
