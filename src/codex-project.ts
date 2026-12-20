import { isAbsolute } from "node:path";

import { codexProxy, type Transport, withCodexControl } from "./codex-thread-name.ts";

interface ThreadTarget {
  threadId: string;
  cwd: string;
  nativeCwd?: string;
}

interface ThreadProject extends ThreadTarget {
  projectId: string | null;
  previousProjectId: string | null;
}

interface ProjectResult {
  project: { id: string; name: string };
  threads: ThreadProject[];
}

const NATIVE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Inspect or assign only the specified native conversations, using the qualified project API. */
export async function projectCodexThreads(
  open: (socket: string) => Transport,
  timeoutMs: number,
  socket: string,
  projectId: string,
  threads: ThreadTarget[],
  assign: boolean,
  beforeAssign?: () => void,
): Promise<ProjectResult> {
  if (!NATIVE_ID.test(projectId)) {
    throw new Error("A canonical Codex project UUID is required");
  }
  const targets = threads.map((thread) => ({ ...thread }));
  const ids = new Set<string>();
  for (const { cwd, threadId } of targets) {
    if (!NATIVE_ID.test(threadId) || !isAbsolute(cwd) || ids.has(threadId)) {
      throw new Error(`Invalid or repeated Codex conversation target ${threadId}`);
    }
    ids.add(threadId);
  }
  return withCodexControl(open, timeoutMs, socket, true, async (client, initialized) => {
    const userAgent = (initialized as { userAgent?: unknown } | null)?.userAgent;
    // The qualified server identifies its originator as workspace-kit or codex-tui.
    if (
      typeof userAgent !== "string" ||
      !/^(?:workspace-kit|codex-tui)\/0\.179\.0(?:\s|$)/.test(userAgent)
    ) {
      throw new Error("Codex project operations require the qualified app-server 0.179.0");
    }
    const result = await client.call("project/read", { projectId });
    const project = (result as { project?: { id?: unknown; name?: unknown } } | null)?.project;
    if (project?.id !== projectId || typeof project.name !== "string") {
      throw new Error(`project/read did not confirm Codex project ${projectId}`);
    }

    const read = async (target: ThreadTarget) => {
      const result = await client.call("thread/read", {
        threadId: target.threadId,
        includeTurns: false,
      });
      const thread = (
        result as { thread?: { id?: unknown; cwd?: unknown; projectId?: unknown } } | null
      )?.thread;
      if (thread?.id !== target.threadId) {
        throw new Error(`thread/read did not confirm conversation ${target.threadId}`);
      }
      if (
        typeof thread.cwd !== "string" ||
        (thread.cwd !== target.cwd && thread.cwd !== target.nativeCwd)
      ) {
        const actual = typeof thread.cwd === "string" ? thread.cwd : "unknown";
        throw new Error(
          `Codex conversation ${target.threadId} cwd ${actual} differs from ${target.cwd}`,
        );
      }
      if (
        thread.projectId !== null &&
        (typeof thread.projectId !== "string" || !NATIVE_ID.test(thread.projectId))
      ) {
        throw new Error(`Codex conversation ${target.threadId} has an invalid project assignment`);
      }
      return { projectId: thread.projectId, cwd: thread.cwd };
    };

    // Complete all native identity checks before any assignment, including targets already in the project.
    const checked: ThreadProject[] = [];
    for (const target of targets) {
      // eslint-disable-next-line no-await-in-loop
      const { cwd, projectId: previousProjectId } = await read(target);
      checked.push({
        threadId: target.threadId,
        cwd,
        projectId: previousProjectId,
        previousProjectId,
      });
    }
    if (assign) {
      const verify = async (target: ThreadProject) => {
        const actual = await read(target);
        if (actual.projectId !== projectId || actual.cwd !== target.cwd) {
          throw new Error(
            `Codex conversation ${target.threadId} project did not match after assignment`,
          );
        }
      };
      const changed = checked.filter((target) => target.projectId !== projectId);
      for (const target of changed) {
        beforeAssign?.();
        // eslint-disable-next-line no-await-in-loop
        await client.call("thread/metadata/update", { threadId: target.threadId, projectId });
        // eslint-disable-next-line no-await-in-loop
        await verify(target);
      }
      // Previously matching threads need no write, but confirm they still match after sibling updates.
      if (changed.length > 0) {
        for (const target of checked.filter((item) => item.previousProjectId === projectId)) {
          // eslint-disable-next-line no-await-in-loop
          await verify(target);
        }
      }
    }
    return {
      project: { id: projectId, name: project.name },
      threads: assign ? checked.map((target) => ({ ...target, projectId })) : checked,
    };
  });
}

/** Native project calls use the local Codex control socket with the same bounded exchange. */
export function codexProject(
  socket: string,
  projectId: string,
  threads: ThreadTarget[],
  assign: boolean,
  beforeAssign?: () => void,
): Promise<ProjectResult> {
  return projectCodexThreads(codexProxy, 15000, socket, projectId, threads, assign, beforeAssign);
}
