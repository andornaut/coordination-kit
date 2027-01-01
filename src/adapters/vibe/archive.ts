// The archive of Vibe conversations, which only its app server writes: a server that runs for the
// requests, apart from that of any window. It makes no request to a model.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

import { isRecord } from "../../core/validate.ts";
import { vibeInstallation } from "./installation.ts";
import { vibeExists } from "./session.ts";

const TIMEOUT_MS = 15_000;

/** Archive those of CONVERSATIONS that Vibe saved, which the user can undo. Refused for one that is open. */
export async function archiveVibe(
  env: NodeJS.ProcessEnv,
  conversations: readonly string[],
): Promise<void> {
  const saved = conversations.filter((conversation) => vibeExists(env, conversation) !== false);
  if (saved.length === 0) {
    return;
  }
  const installed = vibeInstallation(env);
  if (installed === null) {
    throw new Error("the app server of Vibe was not found");
  }
  const child = spawn(installed.server, [], { env, stdio: ["pipe", "pipe", "ignore"] });
  const send = (message: object) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const requests = [
    { method: "initialize", params: { clientInfo: { name: "coordination-kit", version: "0" } } },
    ...saved.map((sessionId) => ({
      method: "session/archive",
      params: { archived: true, sessionId },
    })),
  ];
  const ask = (id: number) => send({ id, ...requests[id] });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Vibe did not answer")), TIMEOUT_MS);
      const end = (error?: Error) => {
        clearTimeout(timer);
        if (error === undefined) {
          resolve();
        } else {
          reject(error);
        }
      };
      child.on("error", end);
      child.stdin.on("error", end);
      child.on("close", (code) => end(new Error(`the app server of Vibe exited ${code}`)));
      createInterface({ input: child.stdout }).on("line", (line) => {
        let answer: unknown;
        try {
          answer = JSON.parse(line);
        } catch {
          answer = null;
        }
        const { error, id } = isRecord(answer) ? answer : {};
        if (typeof id !== "number") {
          return;
        }
        if (error !== undefined) {
          const message = isRecord(error) ? error.message : undefined;
          end(new Error(typeof message === "string" ? message : "Vibe refused"));
        } else if (id + 1 === requests.length) {
          end();
        } else {
          if (id === 0) {
            send({ method: "initialized", params: {} });
          }
          ask(id + 1);
        }
      });
      ask(0);
    });
  } finally {
    child.stdin.end();
    child.kill();
  }
}
