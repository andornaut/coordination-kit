// Whether the kit last started or stopped a Codex or Pi Roam session, whose harness does not tell: the
// Codex app server keeps the thread of an ended session loaded, and `session stop` archives a Pi
// Roam session as its user can.
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import { writeJsonDurable } from "../../core/files/durable.ts";
import type { SessionRecord } from "../../registry/schema.ts";

type Act = "started" | "stopped";
type Acted = Pick<SessionRecord, "conversation" | "harness">;

/** The record of a conversation in LAUNCH-DIR, the private directory of the launch layer. */
export const actFile = (launchDir: string, conversation: string): string =>
  join(launchDir, "session-frontends", `${conversation}.act.json`);

/** Record that the kit started, joined or stopped the session, or saw it do so. Other harnesses need no record. */
export function recordAct(launchDir: string, { conversation, harness }: Acted, act: Act): void {
  if (harness !== "codex" && harness !== "pi-roam") {
    return;
  }
  const path = actFile(launchDir, conversation);
  mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  writeJsonDurable(path, act);
}

/** What the kit last did with the session and when, or null when nothing readable is recorded. */
export function lastAct(
  launchDir: string,
  { conversation }: Pick<Acted, "conversation">,
): { readonly act: Act; readonly at: number } | null {
  const path = actFile(launchDir, conversation);
  try {
    const act: unknown = JSON.parse(readFileSync(path, "utf8"));
    return act === "started" || act === "stopped" ? { act, at: statSync(path).mtimeMs } : null;
  } catch {
    return null;
  }
}
