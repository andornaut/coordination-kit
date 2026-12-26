// Codex's start: the directories that it must trust before a launch, and the name of a session's thread.
import { errorMessage } from "../../core/errors.ts";
import type { CrewList } from "../coordination.ts";
import { crewEntry } from "../crewList.ts";
import type { SessionContext } from "../sessions/context.ts";
import type { Trust } from "../sessions/trust.ts";
import type { Ports, Session, StartResult } from "../types.ts";
import { codexTrust } from "./thread.ts";
import { codexThreadName } from "./threadName.ts";

/** The directories of CREW that Codex must trust: that of its conversations' group, and where they work. */
export const codexDirectories = (crewList: CrewList, crew: string): string[] => {
  const { codexNativeCwd, cwd } = crewEntry(crewList, crew);
  return [...new Set([codexNativeCwd, cwd])];
};

/** Those of DIRECTORIES that Codex does not trust, or cannot say so of. */
export async function untrustedByCodex(
  ports: Ports,
  { codexControlSocket: socket }: CrewList,
  directories: string[],
): Promise<string[]> {
  const read = ports.codexTrust ?? codexTrust;
  const trusted = await Promise.all(
    directories.map((directory) => read(socket, directory, false).catch(() => false)),
  );
  return directories.filter((_directory, index) => !trusted[index]);
}

/**
 * Make sure that Codex trusts the directories of CREW, or throw. Without the trust its frontend asks at the
 * launch, and `thread/start` trusts without asking.
 */
export async function trustCodex(
  ports: Ports,
  crewList: CrewList,
  crew: string,
  trust: Trust,
): Promise<void> {
  const { codexControlSocket: socket } = crewList;
  const call = ports.codexTrust ?? codexTrust;
  const untrusted: string[] = [];
  for (const directory of codexDirectories(crewList, crew)) {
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
  { crewList, ports }: SessionContext,
  { conversation, harness, name }: Session,
): Promise<Pick<StartResult, "nameStatus" | "nameReason">> {
  if (harness !== "codex") {
    return {};
  }
  try {
    const nameThread = ports.codexThreadName ?? codexThreadName;
    return { nameStatus: await nameThread(crewList.codexControlSocket, conversation, name) };
  } catch (error) {
    return { nameStatus: "failed", nameReason: errorMessage(error) };
  }
}
