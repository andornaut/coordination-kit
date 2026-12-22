import { setTimeout as delay } from "node:timers/promises";

import { runTmux } from "./session-observation.ts";
import type { Ports, Session, Tmux } from "./types.ts";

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

function hasVisiblePrompt(tmux: Tmux, session: Session, channel: string | undefined): boolean {
  try {
    return (
      classifyPane(tmux(["capture-pane", "-p", "-t", String(session.pane)]), channel) !== "none"
    );
  } catch {
    return false;
  }
}

interface StopResult {
  role: string;
  harness: string;
  state: string;
  action?: string;
  reason?: string | undefined;
  problemCode?: Session["problemCode"];
}

export async function stopFrontend(
  session: Session,
  observe: (previous: Session) => Session | undefined,
  ports: Ports,
  pending: Set<string>,
): Promise<StopResult> {
  const { harness, id, pane, role, state } = session;
  const label = { role, harness };
  if (state === "missing" || state === "dead") {
    return { ...label, state: "stopped", action: "already-stopped" };
  }
  if (state === "unbound") {
    return { ...label, state, action: "none" };
  }
  if (state !== "live") {
    return {
      ...label,
      state: "blocked",
      reason: namePrompt(ports.tmux ?? runTmux, session).reason,
      ...(session.problemCode ? { problemCode: session.problemCode } : {}),
    };
  }

  const blocked = (problem: string) => ({
    ...label,
    state: "blocked",
    reason: `Pane ${pane}, conversation ${id}. ${problem}`,
  });
  const tmux = ports.tmux ?? runTmux;
  const commandMatches =
    harness === "mistral"
      ? "#{||:#{==:#{pane_current_command},vibe},#{==:#{pane_current_command},vibe-rs}}"
      : `#{==:#{pane_current_command},${harness}}`;
  const sleep = ports.sleep ?? delay;
  if (pending.has(session.role) || hasVisiblePrompt(tmux, session, "coordination-kit")) {
    return blocked("A known pending prompt needs to be handled in its client");
  }
  for (let press = 0; press < 2; press++) {
    const current = observe(session);
    if (current?.state === "dead" || current?.state === "missing") {
      return {
        ...label,
        state: "stopped",
        ...(press === 0 ? { action: "already-stopped" } : {}),
      };
    }
    if (current?.state !== "live" || current.pane !== pane || current.id !== id) {
      return blocked("Frontend identity changed before exit");
    }

    try {
      // Use the client quit shortcut. Never type text or confirm a client prompt.
      tmux([
        "if-shell",
        "-F",
        "-t",
        String(pane),
        `#{&&:${commandMatches},#{==:#{pane_in_mode},0}}`,
        `send-keys -t ${pane} C-d`,
      ]);
    } catch {
      return blocked("Could not request graceful exit");
    }
    if (press === 0) {
      // eslint-disable-next-line no-await-in-loop
      await sleep(100);
    }
  }
  for (let attempt = 0; attempt < 10; attempt++) {
    const actual = observe(session);
    if (actual?.state === "dead" || actual?.state === "missing") {
      return { ...label, state: "stopped" };
    }
    if (attempt < 9) {
      // eslint-disable-next-line no-await-in-loop
      await sleep(250);
    }
  }
  return blocked("Graceful exit did not complete. Check the client and retry");
}
