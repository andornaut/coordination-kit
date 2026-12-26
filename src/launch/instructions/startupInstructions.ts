import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { OPERATOR } from "../../core/address.ts";
import { command } from "../../core/cli/command.ts";
import { errorMessage } from "../../core/errors.ts";
import { keyedMessageId, sha256Hex } from "../../core/ids.ts";
import type { CrewList, Work } from "../coordination.ts";
import { crewEntry, sessionEntry } from "../crewList.ts";
import { deliverySources } from "../delivery/deliveryRunner.ts";
import { deliveryCli, installedCli } from "../delivery/installedKits.ts";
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

/** How the line of crewLine starts. */
export const CREW_LINE = "Other sessions of the crew: ";

/** An instructions file, verbatim under a heading that names its kind and path, or nothing. */
function instructionsSection(kind: "App" | "Crew", path: string | null): string {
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

/** The line that names the other sessions of the crew of the session NAME, or null when it has none. */
export function crewLine(crewList: CrewList, name: string): string | null {
  const others = crewEntry(crewList, sessionEntry(crewList, name).crew)
    .sessions.filter((other) => other !== name)
    .map((other) => {
      const { harness, lead } = sessionEntry(crewList, other);
      return `${other} (${harness}${lead ? ", lead" : ""})`;
    });
  return others.length ? `${CREW_LINE}${others.join(", ")}.` : null;
}

/**
 * Write a session's startup instructions: facts and commands, and then the app and the crew instructions
 * verbatim, each when it exists. A command of the kit prints the general rules.
 */
export function startupInstructions(
  {
    crewList,
    ports,
    settings,
  }: { crewList: CrewList; ports: SystemPorts; settings: WorkspaceSettings },
  session: Pick<Session, "conversation" | "crew" | "cwd" | "harness" | "lead" | "name">,
  { items, lost }: Work,
): StartupInstructions {
  const { root, stateDir } = workspaceLayout(crewList);
  const { conversation, cwd, harness, lead, name } = session;
  const crew = crewEntry(crewList, session.crew);
  const kit = (args: string) => kitCommand(root, ports, args);
  const delivery = deliverySources(root, crewList, settings).length
    ? installedCli(root, deliveryCli)
    : null;
  const others = crewLine(crewList, name);
  const taken = lost.map(({ item, session: taker }) => `${item} (${taker})`);
  const facts = [
    `Session ${name} of crew ${crew.address}, on ${harness}. It has joined the crew: do not run crew join.`,
    lead
      ? "You lead the crew: its messages come to you, unless they name another session or its item."
      : `${crew.sessions[0]} leads the crew, and the crew's messages go there.`,
    ...(others === null ? [] : [others]),
    `Working directory: ${cwd}`,
    `Permission mode: ${harnessMode(settings, harness)}.`,
    ...(harness === "codex" && crew.codexNativeCwd !== cwd
      ? [
          `The Codex app lists this conversation under ${crew.codexNativeCwd}. ` +
            "Work only in the working directory.",
        ]
      : []),
    `Your work items: ${items.join(", ") || "none"}.`,
    ...(taken.length
      ? [`Taken by other sessions since your last start: ${taken.join(", ")}.`]
      : []),
    "",
    `Coordination Kit, for messages, questions, work items and sessions: ${kit("help")}`,
    ...(delivery !== null && "cli" in delivery
      ? [`Delivery Kit, for delivery: ${command(delivery.cli, root, "help")}`]
      : []),
    `For the rules of your work, run ${kit("crew join --instructions")}, ` +
      "now and after a context compaction.",
    "When the user asks for the status, or what is live, in progress or next, run " +
      `${kit(`status ${crew.app}`)}, and for how to report it, ${kit("status --instructions")}.`,
    ...(harness === "vibe" ? ["Messages do not wake you: collect them with msg inbox."] : []),
    "",
  ].join("\n");
  const text =
    facts +
    instructionsSection("App", crewList.apps[crew.app]?.instructions ?? null) +
    instructionsSection("Crew", crew.instructions);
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
        ? { nextAction: "Vibe gets no wakes: tell the session to run msg inbox" }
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
