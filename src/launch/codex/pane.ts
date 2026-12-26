import { CONVERSATION_ID } from "../coordinationCli.ts";
import { workspaceCliPath } from "../delivery/installedKits.ts";
import { quote } from "../panes/shellQuote.ts";
import type { Tmux } from "../types.ts";

const SHORT = "@codex-thread-short";
const HOOK = "pane-title-changed[1000]";

export function setCodexThreadShort(tmux: Tmux, pane: string, id: string | null): void {
  const desired = id && CONVERSATION_ID.test(id) ? id.slice(-12) : "";
  if (tmux(["show-options", "-Apqv", "-t", pane, SHORT]) !== desired) {
    tmux(["set-option", "-p", "-t", pane, SHORT, desired]);
  }
}

function hookCommand(pane: string, root: string) {
  if (!/^%\d+$/.test(pane)) {
    throw new Error("Invalid Codex pane ID");
  }
  const shell = `${[
    process.execPath,
    workspaceCliPath(root),
    "--root",
    root,
    "rebind",
    "--pane",
    pane,
  ]
    .map(quote)
    .join(" ")
    .replaceAll("#", "##")} >/dev/null 2>&1 || :`;
  const command = `run-shell -b "${shell.replace(/[\\"$]/g, "\\$&")}"`;
  const canonical = `run-shell -b "${shell.replace(/[\\"]/g, "\\$&").replace(/\$/g, "\\\\$&")}"`;
  return { shell, command, canonical };
}

export function ownedCodexPaneHook(tmux: Tmux, pane: string, root: string): boolean {
  const { canonical, command } = hookCommand(pane, root);
  const existing = tmux(["show-options", "-pqv", "-t", pane, HOOK]);
  return existing === command || existing === canonical;
}

/** Install a pane-local event handler. Never include the mutable title in shell input. */
export function installCodexPaneHook(tmux: Tmux, pane: string, root: string): void {
  const { canonical, command, shell } = hookCommand(pane, root);
  const existing = tmux(["show-options", "-pqv", "-t", pane, HOOK]);
  if (existing && existing !== command && existing !== canonical) {
    throw new Error("Codex pane hook slot is already occupied");
  }
  if (!existing) {
    const local = tmux(["show-options", "-pq", "-t", pane, "pane-title-changed"]);
    const inherited = tmux(["show-options", "-Apq", "-t", pane, "pane-title-changed"]);
    if (
      !/^pane-title-changed\[\d+\]\s+\S/m.test(local) &&
      /^pane-title-changed\[\d+\]\*?\s+\S/m.test(inherited)
    ) {
      throw new Error("Codex pane hook would shadow an inherited title hook");
    }
    tmux(["set-hook", "-p", "-t", pane, HOOK, command]);
  }
  // A title might already have been emitted by the time the pane was marked. Run once as well.
  tmux(["run-shell", "-b", shell]);
}
