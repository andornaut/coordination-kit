import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { isOneOff, itemOf, OPERATOR, sessionLabel, sessionNamer } from "../../core/address.ts";
import { command } from "../../core/cli/command.ts";
import { errorMessage } from "../../core/errors.ts";
import { keyedMessageId, sha256Hex } from "../../core/ids.ts";
import type { SessionList, Work } from "../coordination.ts";
import { deliverySources } from "../delivery/deliveryRunner.ts";
import { deliveryCli, installedCli } from "../delivery/installedKits.ts";
import { roleEntry, sessionEntry } from "../sessionList.ts";
import { harnessMode } from "../sessions/plan.ts";
import { writePrivate } from "../sessions/privateFile.ts";
import type {
  Ports,
  Session,
  StartupInstructions,
  StartupMessage,
  SystemPorts,
  WorkspaceSettings,
} from "../types.ts";
import { kitCommand, workspaceLayout } from "../workspace.ts";
import { settleInstructions } from "./owedInstructions.ts";

/** How the line of sessionsLine starts. */
export const SESSIONS_LINE = "Other sessions of the role: ";

/** An instructions file, verbatim under a heading that names its kind and path, or nothing. */
function instructionsSection(kind: "Project" | "Role", path: string | null): string {
  if (path === null) {
    return "";
  }
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`${kind} instructions unreadable: ${path}: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  return (
    `\n## ${kind} instructions: ${path}\n\n` +
    `Relative links in this section start from ${dirname(path)}.\n\n${text}`
  );
}

/**
 * The line that names the other sessions of the role of the session NAME, or null when it has none.
 */
export function sessionsLine(sessionList: SessionList, name: string): string | null {
  const others = roleEntry(sessionList, sessionEntry(sessionList, name).address)
    .sessions.filter((other) => other !== name)
    .map((other) => {
      const { address, harness, lead } = sessionEntry(sessionList, other);
      return `${address} (${harness}${lead ? ", lead" : ""})`;
    });
  return others.length ? `${SESSIONS_LINE}${others.join(", ")}.` : null;
}

/**
 * Write a session's startup instructions: facts and commands, and then the project and the role
 * instructions verbatim, each when it exists. A command of the kit prints the general rules.
 */
export function startupInstructions(
  {
    ports,
    sessionList,
    settings,
  }: { sessionList: SessionList; ports: SystemPorts; settings: WorkspaceSettings },
  session: Pick<Session, "conversation" | "address" | "cwd" | "harness" | "lead" | "name">,
  { items, lost }: Work,
): StartupInstructions {
  const { root, stateDir } = workspaceLayout(sessionList);
  const { conversation, cwd, harness, lead, name } = session;
  const labelOf = sessionNamer(Object.values(sessionList.sessions));
  const role = roleEntry(sessionList, session.address);
  const kit = (args: string) => kitCommand(root, ports, args);
  const delivery = deliverySources(root, sessionList, settings).length
    ? installedCli(root, deliveryCli)
    : null;
  const item = itemOf(session.address);
  const others = sessionsLine(sessionList, name);
  const taken = lost.map(({ item, session: taker }) => `${item} by ${labelOf(taker)}`);
  const facts = [
    `You are the session ${sessionLabel(session)}. It has joined the role: do not run session join.`,
    isOneOff(session.address)
      ? `You have an address of your own, for ${item === undefined ? "a one-off task" : `the work item ${item}`}. ` +
        "Begin when a message gives it to you. The messages of the role do not come to you."
      : lead
        ? "You lead the role: its messages come to you, unless they name another session or its item."
        : `${labelOf(role.sessions[0]!)} leads the role, and the role's messages go there.`,
    ...(others === null ? [] : [others]),
    `Working directory: ${cwd}`,
    `Permission mode: ${harnessMode(settings, harness)}.`,
    ...(harness === "codex" && root !== cwd
      ? [
          `The Codex app lists this conversation under ${root}. ` +
            "Work only in the working directory.",
        ]
      : []),
    `Your work items: ${items.join(", ") || "none"}.`,
    ...(taken.length ? [`Taken from you since your last start: ${taken.join(", ")}.`] : []),
    "",
    `Coordination Kit, for messages, questions, work items and sessions: ${kit("help")}`,
    "Use this prefix for each of its commands, also from linked worktrees.",
    ...(delivery !== null && "cli" in delivery
      ? [`Delivery Kit, for delivery: ${command(delivery.cli, root, "help")}`]
      : []),
    `For the rules of your work, run ${kit("instructions show work")}, ` +
      "now and after a context compaction.",
    "When the user asks for the status, or what is live, in progress or next, run " +
      `${kit(`status ${role.project}`)}, and for how to report it, ${kit("instructions show status")}.`,
    ...(harness === "vibe" ? ["Messages do not wake you: collect them with msg list."] : []),
    "",
  ].join("\n");
  const text =
    facts +
    instructionsSection("Project", sessionList.projects[role.project]?.instructions ?? null) +
    instructionsSection("Role", role.instructions);
  const hash = sha256Hex(text);
  const instructionsDir = resolve(stateDir, "startup-instructions");
  // A stable name, because the /clear hook of a running session reads it; see writeLaunchSettings.
  const path = resolve(instructionsDir, `${conversation}.md`);
  mkdirSync(instructionsDir, { recursive: true, mode: 0o700 });
  // A crash can leave a file without its whole text.
  if (!existsSync(path) || readFileSync(path, "utf8") !== text) {
    writePrivate(path, text);
  }
  return { path, hash };
}

/** The key of the startup message for one version of a session's instructions. */
function startupMessageKey(
  session: Pick<Session, "conversation" | "harness" | "name">,
  instructions: Pick<StartupInstructions, "hash">,
): string {
  const { conversation, harness, name } = session;
  const parts = ["startup-instructions", name, harness, conversation, instructions.hash];
  return `startup-message:${sha256Hex(JSON.stringify(parts))}`;
}

/** Send a session its startup message as the operator. */
export async function queueStartupMessage(
  { coordination }: Ports,
  root: string,
  session: Pick<Session, "conversation" | "harness" | "name">,
  instructions: StartupInstructions,
): Promise<StartupMessage> {
  const key = startupMessageKey(session, instructions);
  try {
    const body = readFileSync(instructions.path, "utf8");
    // It stores the message before it wakes the session.
    const sent = await coordination.sendMessage({ body, key, session: session.name });
    settleInstructions(workspaceLayout({ root }).stateDir, session.conversation);
    return {
      ...sent,
      ...(session.harness === "vibe" && sent.state !== "closed" && sent.wake !== "accepted"
        ? { nextAction: "Vibe gets no wakes: tell the session to run msg list" }
        : {}),
    };
  } catch (error) {
    return {
      id: keyedMessageId(OPERATOR, key),
      state: "unverified",
      reason: `It is unknown whether the message was stored: ${errorMessage(error)}`,
    };
  }
}
