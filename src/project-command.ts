import { codexProject } from "./codex-project.ts";
import { EXIT_OK, EXIT_PROBLEMS, UsageError, workspaceRoot } from "./command-line.ts";
import { CONVERSATION_ID, readRoleList, resolveAddresses, roleEntry } from "./coordination-cli.ts";
import { Refusal } from "./refusal.ts";
import type { Ports, Request, RoleList } from "./types.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

interface ProjectPorts extends Ports {
  codexProject?: typeof codexProject;
}

interface SelectedThread {
  role: string;
  threadId: string;
  cwd: string;
  nativeCwd?: string;
}

/** Select distinct, current registry bindings for the exact approved scope. */
function selectThreads(list: RoleList, addresses: string[]): SelectedThread[] {
  return resolveAddresses(list, addresses).map((role) => {
    const entry = roleEntry(list, role);
    const threadId = entry.conversations.codex;
    if (entry.harness !== "codex" || threadId === null || !CONVERSATION_ID.test(threadId)) {
      throw new Refusal("project-role-unverified", `No exact effective Codex thread for ${role}`, {
        role,
      });
    }
    if (
      Object.values(list.roles).some(
        (other) => other.address !== role && other.conversations.codex === threadId,
      )
    ) {
      throw new Refusal(
        "project-thread-ambiguous",
        `Multiple roles bind Codex thread ${threadId}`,
        {
          role,
          threadId,
        },
      );
    }
    return {
      role,
      threadId,
      cwd: entry.cwd,
      ...(entry.codexNativeCwd ? { nativeCwd: entry.codexNativeCwd } : {}),
    };
  });
}

/** Check or change project membership without changing the role bindings or launching sessions. */
export async function runProjectCommand(ports: ProjectPorts, request: Request): Promise<number> {
  if (!request.project || !CONVERSATION_ID.test(request.project) || !request.addresses.length) {
    throw new UsageError(`${request.command} needs --project UUID and ADDRESS...`, request.command);
  }
  const root = workspaceRoot(ports.env ?? process.env, request);
  readWorkspaceSettings(root, ports.readFile);
  const assign = request.command === "project-assign";
  const list = readRoleList(ports, root);
  const selected = selectThreads(list, request.addresses);
  const socket = list.codexControlSocket;
  if (socket === null) {
    throw new Refusal("project-socket-unavailable", "No registered Codex control socket");
  }
  const revalidate = () => {
    const current = readRoleList(ports, root);
    if (
      current.revision !== list.revision ||
      current.codexControlSocket !== socket ||
      JSON.stringify(selectThreads(current, request.addresses)) !== JSON.stringify(selected)
    ) {
      throw new Refusal("project-registry-changed", "Registered Codex thread scope changed");
    }
  };

  const result = await (ports.codexProject ?? codexProject)(
    socket,
    request.project,
    selected.map(({ cwd, nativeCwd, threadId }) => ({
      threadId,
      cwd,
      ...(nativeCwd ? { nativeCwd } : {}),
    })),
    assign,
    assign ? revalidate : undefined,
  );
  revalidate();
  const threads = selected.map(({ cwd, nativeCwd, role, threadId }) => {
    const thread = result.threads.find((candidate) => candidate.threadId === threadId);
    if (!thread || (thread.cwd !== cwd && thread.cwd !== nativeCwd)) {
      throw new Error(`Codex did not confirm the exact selected thread for ${role}`);
    }
    return { role, ...thread };
  });
  const ok =
    result.project.id === request.project &&
    threads.every((thread) => thread.projectId === request.project);
  (ports.output ?? console.log)(
    JSON.stringify({ schema: 1, revision: list.revision, project: result.project, threads, ok }),
  );
  return ok ? EXIT_OK : EXIT_PROBLEMS;
}
