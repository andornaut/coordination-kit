import { shellWord } from "../../core/cli/command.ts";
import { CONVERSATION_ID_PATTERN } from "../../core/validate.ts";
import type { Tmux } from "../types.ts";

const SHORT = "@codex-thread-short";
/** A changed title can show a reset, and the end of the pane's process the end of the session. */
const EVENTS = ["pane-title-changed", "pane-died"] as const;
const slot = (event: (typeof EVENTS)[number]) => `${event}[1000]`;

export function setCodexThreadShort(tmux: Tmux, pane: string, id: string | null): void {
  const desired = id && CONVERSATION_ID_PATTERN.test(id) ? id.slice(-12) : "";
  if (tmux(["show-options", "-Apqv", "-t", pane, SHORT]) !== desired) {
    tmux(["set-option", "-p", "-t", pane, SHORT, desired]);
  }
}

/** What the hook of a pane runs: the CLI file, for the root at ROOT. */
export interface PaneHook {
  readonly cli: string;
  readonly root: string;
}

function hookCommand(pane: string, { cli, root }: PaneHook) {
  if (!/^%\d+$/.test(pane)) {
    throw new Error("Invalid Codex pane ID");
  }
  const shell = `${[
    process.execPath,
    cli,
    "--workspace",
    root,
    "session",
    "observe",
    "--pane",
    pane,
  ]
    .map(shellWord)
    .join(" ")
    .replaceAll("#", "##")} >/dev/null 2>&1 || :`;
  const command = `run-shell -b "${shell.replace(/[\\"$]/g, "\\$&")}"`;
  const canonical = `run-shell -b "${shell.replace(/[\\"]/g, "\\$&").replace(/\$/g, "\\\\$&")}"`;
  return { shell, command, canonical };
}

export function ownedCodexPaneHook(tmux: Tmux, pane: string, hook: PaneHook): boolean {
  const { canonical, command } = hookCommand(pane, hook);
  const existing = tmux(["show-options", "-pqv", "-t", pane, slot("pane-title-changed")]);
  return existing === command || existing === canonical;
}

/** Install the pane-local event handlers. Never include the mutable title in shell input. */
export function installCodexPaneHook(tmux: Tmux, pane: string, hook: PaneHook): void {
  const { canonical, command, shell } = hookCommand(pane, hook);
  for (const event of EVENTS) {
    const existing = tmux(["show-options", "-pqv", "-t", pane, slot(event)]);
    if (existing && existing !== command && existing !== canonical) {
      throw new Error("Codex pane hook slot is already occupied");
    }
    if (!existing) {
      const local = tmux(["show-options", "-pq", "-t", pane, event]);
      const inherited = tmux(["show-options", "-Apq", "-t", pane, event]);
      if (
        !new RegExp(String.raw`^${event}\[\d+\]\s+\S`, "m").test(local) &&
        new RegExp(String.raw`^${event}\[\d+\]\*?\s+\S`, "m").test(inherited)
      ) {
        throw new Error(`Codex pane hook would shadow an inherited ${event} hook`);
      }
      tmux(["set-hook", "-p", "-t", pane, slot(event), command]);
    }
  }
  // A title might already have been emitted by the time the pane was marked. Run once as well.
  tmux(["run-shell", "-b", shell]);
}
