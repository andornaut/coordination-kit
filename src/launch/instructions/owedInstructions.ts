// The conversations that still have to get their startup instructions. The record is written before
// a launch or a Codex reset and removed once the message is stored, so an interrupted command
// leaves it to the next one.
import { rmSync } from "node:fs";

import { isRecord } from "../../core/validate.ts";
import type { Work } from "../coordination.ts";
import { frontendFile, readPrivateJson, writePrivate } from "../sessions/privateFile.ts";

const recordFile = (stateDir: string, conversation: string): string =>
  frontendFile(stateDir, conversation, "owed.json");

/** Record that CONVERSATION has to get instructions, which name WORK. */
export function oweInstructions(stateDir: string, conversation: string, work: Work): void {
  writePrivate(recordFile(stateDir, conversation), `${JSON.stringify(work)}\n`);
}

/** The work that the instructions owed to CONVERSATION name, or null when it has them. */
export function owedInstructions(stateDir: string, conversation: string): Work | null {
  const found = readPrivateJson(recordFile(stateDir, conversation));
  return isRecord(found) && Array.isArray(found.items) && Array.isArray(found.lost)
    ? (found as unknown as Work)
    : null;
}

export function settleInstructions(stateDir: string, conversation: string): void {
  rmSync(recordFile(stateDir, conversation), { force: true });
}
