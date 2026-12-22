import { codexProject } from "./codex-project.ts";
import { EXIT_OK, EXIT_PROBLEMS, UsageError, workspaceRoot } from "./command-line.ts";
import {
  CONVERSATION_ID,
  readCrewList,
  selectedSessions,
  sessionEntry,
} from "./coordination-cli.ts";
import { Refusal } from "./refusal.ts";
import type { CrewList, Ports, Request } from "./types.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

interface ProjectPorts extends Ports {
  codexProject?: typeof codexProject;
}

interface SelectedThread {
  name: string;
  threadId: string;
  cwd: string;
  nativeCwd: string;
}

/** The conversations of the selected Codex sessions. A NAME of another harness is refused. */
function selectThreads(list: CrewList, { crew, names }: Request): SelectedThread[] {
  const selection = { names, harness: "codex" as const, ...(crew ? { crew } : {}) };
  return selectedSessions(list, selection).map((name) => {
    const { codexNativeCwd, conversation, cwd, harness } = sessionEntry(list, name);
    if (harness !== "codex") {
      throw new Refusal("project-session-unsupported", `${name} is not a Codex session`, {
        session: name,
      });
    }
    return { name, threadId: conversation, cwd, nativeCwd: codexNativeCwd };
  });
}

/** Check or change project membership without changing the crews or launching sessions. */
export async function runProjectCommand(ports: ProjectPorts, request: Request): Promise<number> {
  if (!request.project || !CONVERSATION_ID.test(request.project)) {
    throw new UsageError(`${request.command} needs --project UUID`, request.command);
  }
  const root = workspaceRoot(ports.env ?? process.env, request);
  readWorkspaceSettings(root, ports.readFile);
  const assign = request.command === "project-assign";
  const list = readCrewList(ports, root);
  const selected = selectThreads(list, request);
  const socket = list.codexControlSocket;
  if (socket === null) {
    throw new Refusal("project-socket-unavailable", "No registered Codex control socket");
  }
  const revalidate = () => {
    const current = readCrewList(ports, root);
    if (
      current.codexControlSocket !== socket ||
      JSON.stringify(selectThreads(current, request)) !== JSON.stringify(selected)
    ) {
      throw new Refusal("project-sessions-changed", "The selected Codex sessions changed");
    }
  };

  const result = await (ports.codexProject ?? codexProject)(
    socket,
    request.project,
    selected.map(({ cwd, nativeCwd, threadId }) => ({ threadId, cwd, nativeCwd })),
    assign,
    assign ? revalidate : undefined,
  );
  revalidate();
  const threads = selected.map(({ cwd, name, nativeCwd, threadId }) => {
    const thread = result.threads.find((candidate) => candidate.threadId === threadId);
    if (!thread || (thread.cwd !== cwd && thread.cwd !== nativeCwd)) {
      throw new Error(`Codex did not confirm the exact selected thread for ${name}`);
    }
    return { name, ...thread };
  });
  const ok =
    result.project.id === request.project &&
    threads.every((thread) => thread.projectId === request.project);
  (ports.output ?? console.log)(
    JSON.stringify({ schema: 2, revision: list.revision, project: result.project, threads, ok }),
  );
  return ok ? EXIT_OK : EXIT_PROBLEMS;
}
