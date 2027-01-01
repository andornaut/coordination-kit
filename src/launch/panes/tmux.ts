// Run tmux, read what it prints, and send keys to a pane.
import { execFileSync } from "node:child_process";

import type { Harness } from "../../registry/schema.ts";
import type { Tmux } from "../types.ts";

/** Run tmux, for at most MS when it is given. */
export const tmuxWithin =
  (ms?: number): Tmux =>
  (args) => {
    try {
      return execFileSync("tmux", args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: ms,
      }).replace(/\r?\n$/u, "");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        const missing = new Error("tmux is not installed, or not on PATH", { cause: error });
        throw Object.assign(missing, { code: "ENOENT" });
      }
      throw error;
    }
  };

export const runTmux: Tmux = tmuxWithin();

/** The value of FIELD, which a tmux format printed with `q:`. */
export const unquoteField = (field: string): string => field.replace(/\\(.)/gu, "$1");

/** Whether ERROR says that no tmux server runs. */
export function missingTmuxServer(error: unknown): boolean {
  return /^(?:no server running|no sessions|error connecting to .* \(No such file or directory\))/m.test(
    String((error as { stderr?: unknown } | null)?.stderr),
  );
}

/**
 * Send KEYS while HARNESS runs in the foreground of PANE outside copy mode. Returns whether they
 * were sent. Grok gets none, because a key can answer a question that opens at that moment.
 */
export function sendKeys(tmux: Tmux, pane: string, harness: Harness, keys: string): boolean {
  if (harness === "grok") {
    throw new Error("The kit presses no key in Grok");
  }
  const running =
    harness === "vibe"
      ? "#{||:#{==:#{pane_current_command},vibe},#{==:#{pane_current_command},vibe-rs}}"
      : `#{==:#{pane_current_command},${harness}}`;
  return (
    tmux([
      "if-shell",
      "-F",
      "-t",
      pane,
      `#{&&:${running},#{==:#{pane_in_mode},0}}`,
      `send-keys -t ${pane} ${keys} ; display-message -p sent`,
    ]) === "sent"
  );
}
