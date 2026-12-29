// Codex's start: the directories that it must trust before a launch, and the name of a session's
// thread.
import { errorMessage } from "../../core/errors.ts";
import type { SessionList } from "../coordination.ts";
import { codexSocket, roleEntry } from "../sessionList.ts";
import type { SessionContext } from "../sessions/context.ts";
import type { Trust } from "../sessions/trust.ts";
import type { Ports, Session, StartResult } from "../types.ts";
import { codexTrust } from "./thread.ts";
import { codexThreadName } from "./threadName.ts";

/**
 * The directories of ADDRESS that Codex must trust: the root, which groups its conversations,
 * and where they work.
 */
export const codexDirectories = (sessionList: SessionList, address: string): string[] => {
  const { cwd } = roleEntry(sessionList, address);
  return [...new Set([sessionList.root, cwd])];
};

/** Those of DIRECTORIES that Codex does not trust, or cannot say so of. */
export async function untrustedByCodex(
  ports: Ports,
  sessionList: SessionList,
  directories: string[],
): Promise<string[]> {
  const socket = codexSocket(sessionList);
  const read = ports.codexTrust ?? codexTrust;
  const trusted = await Promise.all(
    directories.map((directory) => read(socket, directory, false).catch(() => false)),
  );
  return directories.filter((_directory, index) => !trusted[index]);
}

/**
 * Make sure that Codex trusts the directories of ADDRESS, or throw. Without the trust its frontend
 * asks at the launch, and `thread/start` trusts without asking.
 */
export async function trustCodex(
  ports: Ports,
  sessionList: SessionList,
  address: string,
  trust: Trust,
): Promise<void> {
  const socket = codexSocket(sessionList);
  const call = ports.codexTrust ?? codexTrust;
  const untrusted: string[] = [];
  for (const directory of codexDirectories(sessionList, address)) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await call(socket, directory, false))) {
      untrusted.push(directory);
    }
  }
  for (const directory of untrusted) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await trust.allows(directory))) {
      throw trust.refusal(directory);
    }
  }
  for (const directory of untrusted) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await call(socket, directory, true))) {
      throw new Error(`Codex did not record that it trusts ${directory}`);
    }
  }
}

/**
 * Name a Codex session's thread. A failure never blocks the launch: it is reported in the session's
 * result and as a problem.
 */
export async function nameCodexSession(
  { ports, sessionList }: SessionContext,
  { conversation, harness, title }: Session,
): Promise<Pick<StartResult, "nameStatus" | "nameReason">> {
  if (harness !== "codex") {
    return {};
  }
  try {
    const nameThread = ports.codexThreadName ?? codexThreadName;
    return { nameStatus: await nameThread(codexSocket(sessionList), conversation, title) };
  } catch (error) {
    return { nameStatus: "failed", nameReason: errorMessage(error) };
  }
}
