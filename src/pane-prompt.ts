import { homedir } from "node:os";

import type { Session, Tmux } from "./types.ts";

const OPTION = "1. I am using this for local development";

export type PaneKind = "channels" | "other-prompt" | "trust" | "none";

export const PROMPT_REASONS: Record<Exclude<PaneKind, "none">, string> = {
  channels: "The development-channels prompt is waiting for the user",
  trust: "Directory-trust prompt is waiting for the user",
  "other-prompt": "An unrecognized prompt is waiting for the user",
};

// Classifies captured pane text; only the exact development channel dialog is confirmable.
export function classifyPane(text: string, channel: string | undefined): PaneKind {
  const lines = text.split("\n").map((line) => line.trim());
  if (lines.some((line) => line.includes("Loading development channels"))) {
    const highlighted = lines.some((line) => line === `❯ ${OPTION}`);
    const channels = lines.filter((line) => line.startsWith("Channels:"));
    const exactChannel =
      channel && channels.length === 1 && channels[0] === `Channels: server:${channel}`;
    const pointers = lines.filter((line) => line.includes("❯")).length;
    const draft = lines.some((line) => /^[│|]?\s*>\s*\S/.test(line));
    return highlighted && exactChannel && pointers === 1 && !draft ? "channels" : "other-prompt";
  }
  if (/trust (?:this folder|the files)|Do you trust/i.test(text)) {
    return "trust";
  }
  if (lines.some((line) => /^❯\s*\d+\.\s/.test(line))) {
    return "other-prompt";
  }
  return "none";
}

/**
 * The option that Claude's trust dialog for exactly DIRECTORY highlights, or null when TEXT does not end
 * with that dialog, as Claude 2.1.354 shows it. A dialog that trusts more, such as a repository, or that
 * lists what the directory's settings run, differs. So does one whose path is wrapped or cut short.
 */
export function trustSelection(text: string, directory: string): "no" | "yes" | null {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const [path = "", ...rest] = lines.slice(lines.lastIndexOf("Trust this folder?") + 1);
  if (!lines.includes("Trust this folder?") || path.replace(/^~(?=\/)/, homedir()) !== directory) {
    return null;
  }
  const shows = (no: string, yes: string): boolean =>
    rest.join("\n") ===
    [
      "Files here can run code without asking. Learn more",
      `${no}No, exit`,
      `${yes}Yes, I trust this folder`,
      "enter to confirm · esc to cancel",
    ].join("\n");
  return shows("❯ ", "") ? "no" : shows("", "❯ ") ? "yes" : null;
}

/** SESSION with the prompt that its pane shows added to its reason, when it is blocked. */
export function namePrompt<S extends Pick<Session, "pane" | "reason" | "state">>(
  tmux: Tmux,
  session: S,
): S {
  if (session.state !== "blocked" || !session.pane) {
    return session;
  }
  let kind: PaneKind;
  try {
    kind = classifyPane(tmux(["capture-pane", "-p", "-t", session.pane]), "coordination-kit");
  } catch {
    return session;
  }
  return kind === "none"
    ? session
    : { ...session, reason: [session.reason, PROMPT_REASONS[kind]].filter(Boolean).join(". ") };
}
