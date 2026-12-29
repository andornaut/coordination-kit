// Pi's start. Pi blanks its command line, so only the proof that Coordination Kit's extension
// records shows which session a pane runs, and that extension loads after Pi's question whether to
// trust the project.
import { join } from "node:path";

import { errorMessage } from "../../core/errors.ts";
import { sendKeys } from "../panes/tmux.ts";
import { observeCurrent, type SessionContext } from "../sessions/context.ts";
import { isStopped } from "../sessions/plan.ts";
import type { Trust } from "../sessions/trust.ts";
import type { Session } from "../types.ts";

const TITLE = "Trust project folder?";
const BODY =
  "This allows pi to load .pi settings and resources, install missing project packages, " +
  "and execute project extensions.";
const POLL_MS = 250;
/** Pi loads its extensions and connects its MCP servers before it reports the session. */
const START_MS = 30_000;
/** The Pi Roam server looks for new sessions every 5 seconds (POLL_MS in relay.ts). */
const CONNECT_MS = 10_000;

/**
 * Whether TEXT ends with Pi's question whether to trust exactly DIRECTORY, as Pi 1.11.0 shows it,
 * with the answer for that directory alone highlighted.
 */
function asksTrust(text: string, directory: string): boolean {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const start = lines.lastIndexOf(TITLE);
  if (start < 0 || lines[start + 1] !== directory) {
    return false;
  }
  const suffix = [
    BODY,
    "→ Trust",
    `Trust parent folder (${join(directory, "..")})`,
    "Trust (this session only)",
    "Do not trust",
    "Do not trust (this session only)",
    "↑↓ navigate  enter select  escape/ctrl+c cancel",
  ].join(" ");
  return lines.slice(start + 2).join(" ") === suffix;
}

/**
 * Wait until the Pi session NAME is live, and answer its trust question when the user agrees. With
 * ONLY-ASKED, return at once unless the pane shows that question, which an earlier start left
 * there.
 */
export async function settlePi(
  context: SessionContext,
  name: string,
  trust: Trust,
  onlyAsked = false,
): Promise<Session | undefined> {
  const { ports } = context;
  let deadline = ports.now() + START_MS;
  let answered = false;
  for (;;) {
    // The proof arrives in the session list.
    const session = observeCurrent(context, name);
    const gone = !session?.pane || (isStopped(session) && !session.shell);
    if (gone || session.state === "live") {
      return session;
    }
    const pane = session.pane!;
    const asked = asksTrust(ports.tmux(["capture-pane", "-p", "-J", "-t", pane]), session.cwd);
    if (onlyAsked && !asked && !answered) {
      return session;
    }
    if (asked && !answered) {
      const before = ports.now();
      // eslint-disable-next-line no-await-in-loop
      if (!(await trust.allows(session.cwd))) {
        throw trust.refusal(session.cwd);
      }
      // The time that the user takes to answer does not count.
      deadline += ports.now() - before;
      // The user can have answered in the pane meanwhile. Enter goes to this question only.
      if (asksTrust(ports.tmux(["capture-pane", "-p", "-J", "-t", pane]), session.cwd)) {
        try {
          answered = sendKeys(ports.tmux, pane, "pi", "Enter");
        } catch (error) {
          throw new Error(`Pi's trust question was not answered: ${errorMessage(error)}`, {
            cause: error,
          });
        }
      }
    }
    if (ports.now() >= deadline) {
      return session;
    }
    // eslint-disable-next-line no-await-in-loop
    await ports.sleep(POLL_MS);
  }
}

/** Wait until the server connects the Pi Roam session NAME to the wake service, so that its messages wake it. */
export async function settlePiRoam(
  context: SessionContext,
  name: string,
): Promise<Session | undefined> {
  const { current, ports } = context;
  const deadline = ports.now() + CONNECT_MS;
  while (current(name)?.sessions[name]?.frontend === null && ports.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    await ports.sleep(POLL_MS);
  }
  return observeCurrent(context, name);
}
