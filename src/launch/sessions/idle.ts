// The one rule by which `session stop`, `session restart` and `session regroup` wait for sessions:
// each is acted on as soon as it is idle, and one that stays busy is left alone. `session stop --all` acts on
// none until all are idle.
import { sessionLabel } from "../../core/address.ts";
import { errorMessage } from "../../core/errors.ts";
import { idleObstacle, viewPane } from "../claude/pane.ts";
import { codexThreadGroup } from "../codex/grouping.ts";
import { editorObstacle, viewEditor } from "../panes/editor.ts";
import { grokScreen } from "../panes/grok.ts";
import { classifyPane, PROMPT_REASONS, showsQuestion } from "../panes/prompt.ts";
import { COPY_MODE, readScreen } from "../panes/screen.ts";
import { sessionEntry } from "../sessionList.ts";
import type { Ports, Session, WorkspaceSettings } from "../types.ts";
import { type SessionContext, sessionContext } from "./context.ts";
import { CODEX_NOT_IDLE, codexTarget, DETACHED } from "./grouping.ts";
import { observeSessions } from "./observation.ts";
import { isStopped } from "./plan.ts";
import { LifecycleBusy, LONG_WAIT_SECONDS, withWorkspaceLifecycle } from "./workspaceLifecycle.ts";

/** How long a command waits for each session to be idle. */
const IDLE_WAIT_MS = 600_000;
const POLL_MS = 2000;
/** After how long the command names the sessions that it waits for, and why. */
const NOTICE_MS = 5000;
/** How long a command waits for another one before it acts on idle sessions. */
const ACT_WAIT_SECONDS = 60;

const BUSY = "The session is busy";

/**
 * Whether the pane TEXT of a session of HARNESS, other than Claude, shows a running turn or a command that
 * the user runs with `!`: `(4s • esc to interrupt)` in Codex, `(4s Esc/Ctrl+C to interrupt)` in Vibe, and in
 * Pi its editor's rule for a turn and `⠋ Running... (escape to cancel)` for a command. All follow a sign that
 * moves, which a quote in the conversation lacks. Grok names the key that cancels it in its last line.
 */
export const showsTurn = (harness: string, text: string): boolean =>
  harness === "grok"
    ? grokScreen(text).busy
    : (harness === "pi"
        ? /^(?:─+ \S Working ─|\s*[\u2800-\u28FF] Running\.\.\. \()/mu
        : /^\s*[•◦\u2800-\u28FF]{1,2} .*\s*\(\d[^()]*\b(?:esc|ctrl\+c)(?: again)? to\s+interrupt\)/imu
      ).test(text);

/** Why the prompt that PANE shows keeps its session busy, or null without one. */
function promptShown(text: string): string | null {
  const kind = classifyPane(text);
  return kind === "none" ? null : PROMPT_REASONS[kind];
}

/** Why the dialog in the pane of SESSION, which is not verified, keeps it busy, or null. */
export function dialogReason({ ports }: SessionContext, { pane }: Session): string | null {
  try {
    return pane ? promptShown(ports.tmux(["capture-pane", "-p", "-t", pane])) : null;
  } catch {
    return null;
  }
}

/** Why the pane shows that SESSION is busy, or null. See busyReason for JOBS. */
function paneReason(
  { ports }: SessionContext,
  { harness, state }: Session,
  pane: string,
  jobs: boolean,
) {
  try {
    if (harness === "claude") {
      return idleObstacle(viewPane(ports.tmux, pane), jobs);
    }
    // A verified session can quote a dialog.
    const prompt = (text: string) => (state === "live" ? null : promptShown(text));
    if (harness === "codex" || harness === "pi") {
      const editor = viewEditor(ports.tmux, harness, pane);
      return showsTurn(harness, editor.text)
        ? BUSY
        : (prompt(editor.text) ?? editorObstacle(editor, harness));
    }
    const { copyMode, text } = readScreen(ports.tmux, pane);
    if (copyMode) {
      return COPY_MODE;
    }
    if ((harness === "grok" || harness === "vibe") && showsQuestion(harness, text)) {
      return PROMPT_REASONS.question;
    }
    if (harness === "grok" && grokScreen(text).draft) {
      return "Grok's prompt holds a draft, which this command does not clear";
    }
    return showsTurn(harness, text) ? BUSY : prompt(text);
  } catch (error) {
    return `The pane cannot be read: ${errorMessage(error)}`;
  }
}

/**
 * Why the app server keeps the Codex SESSION busy, null when no turn runs there, and undefined when
 * it does not say. LOADED is whether an idle conversation has to be loaded too.
 */
async function threadReason(
  context: SessionContext,
  session: Session,
  loaded: boolean,
): Promise<string | null | undefined> {
  try {
    const { socket, target } = codexTarget(context, session);
    const read = context.ports.codexThreadGroup ?? codexThreadGroup;
    const { idle, unloaded = false } = await read(socket, target);
    return idle || (unloaded && !loaded) ? null : CODEX_NOT_IDLE;
  } catch {
    return undefined;
  }
}

/** Whether the session NAME waits for the user's answer to a recorded question. */
function hasQuestion({ ports }: SessionContext, name: string): boolean {
  const { pendingQuestions, reason, status } = ports.coordination.store();
  if (status === "unavailable") {
    throw new Error(`Whether the session has a pending question is unknown: ${reason}`);
  }
  return pendingQuestions.some((question) => question.session === name);
}

/**
 * Why SESSION is busy, or null when it can be acted on: it is idle, does not run or cannot be
 * identified. Throws when that cannot be known. JOBS is whether a background job of Claude counts, which
 * the end of Claude stops. See threadReason for LOADED.
 */
export async function busyReason(
  context: SessionContext,
  session: Session,
  { jobs = true, loaded = false } = {},
): Promise<string | null> {
  const { harness, name, pane } = session;
  const thread = () =>
    harness === "codex" ? threadReason(context, session, loaded) : Promise.resolve(undefined);
  if (isStopped(session)) {
    // The app server can still run the turn of a frontend that ended.
    return (await thread()) ?? null;
  }
  if (harness === "pi-roam" ? session.state !== "live" : session.frontendPid === undefined) {
    return null;
  }
  const shown = pane ? paneReason(context, session, pane, jobs) : null;
  if (shown !== null || session.busy) {
    return shown ?? BUSY;
  }
  // An archive would close what a Pi Roam session asked.
  if (session.waitsForAnswer) {
    return PROMPT_REASONS.question;
  }
  const running = await thread();
  if (running) {
    return running;
  }
  if (!pane && harness !== "pi-roam" && running === undefined) {
    throw new Error("Whether a turn runs is unknown, because the session has no known pane");
  }
  return hasQuestion(context, name) ? "The session has a pending question" : null;
}

/** What a session shows: why it is busy, null when it can be acted on, or why that is unknown. */
type Look = string | Error | null;

interface Steps<T> {
  /** See busyReason. Without it, no session is waited for. */
  look?: (context: SessionContext, session: Session) => Promise<string | null>;
  /** Wait for as long as a session is busy or cannot be read, and not only for IDLE_WAIT_MS. */
  patient?: boolean;
  /** Act on none until all can be acted on, and leave all alone when one stays busy or cannot be read. */
  together?: boolean;
  /**
   * Act on the sessions NAMES, which can be acted on, and return what became of each. One without a
   * result is busy again.
   */
  act: (context: SessionContext, names: string[]) => Promise<Map<string, T>>;
  /** The result of the session NAME, which is left alone for REASON: it is BUSY or may be. */
  leave: (name: string, reason: string, busy: boolean) => T;
}

async function lookAt<T>(
  { look }: Steps<T>,
  context: SessionContext,
  names: string[],
): Promise<Map<string, Look>> {
  const { ports, sessionList, settings } = context;
  if (!look) {
    return new Map(names.map((name) => [name, null]));
  }
  const sessions = observeSessions(sessionList, settings, ports, names);
  return new Map(
    await Promise.all(
      sessions.map(async (session): Promise<[string, Look]> => {
        try {
          return [session.name, await look(context, session)];
        } catch (error) {
          return [session.name, error instanceof Error ? error : new Error(String(error))];
        }
      }),
    ),
  );
}

/** How long a command that acts on sessions waits for another. A detached one must not give up. */
export const actWaitSeconds = ({ env = process.env }: Ports): number =>
  env[DETACHED] === undefined ? ACT_WAIT_SECONDS : LONG_WAIT_SECONDS;

/**
 * Act on each of the sessions NAMES as soon as it is idle, and return the results in the order of
 * NAMES. The lifecycle lock is held only while STEPS act, on every session that is idle at that
 * moment, and each is looked at again under the lock. So a command that waits blocks no other one.
 * With `together` it waits for all of them first.
 */
export async function actWhenIdle<T>(
  ports: Ports,
  settings: WorkspaceSettings,
  names: string[],
  steps: Steps<T>,
): Promise<T[]> {
  const results = new Map<string, T>();
  /** Why each session is busy, or null for an idle one. */
  const reasons = new Map<string, string | null>();
  const noticed = new Set<string>();
  // The clear of a conversation or a new session changes the list while the command waits.
  const fresh = () => sessionContext(ports, settings, ports.coordination.sessionList());
  const clock = fresh().ports;
  const began = clock.now();
  let context = fresh();
  /** The sessions of SELECTED that can be acted on. The others stay for later or are left alone. */
  const ready = async (selected: string[]): Promise<string[]> => {
    context = fresh();
    const { sessions } = context.sessionList;
    const known = selected.filter((name) => Object.hasOwn(sessions, name));
    for (const name of selected.filter((other) => !known.includes(other))) {
      results.set(name, steps.leave(name, "The session left its role", false));
    }
    const looks = await lookAt(steps, context, known);
    for (const [name, look] of looks) {
      if (look instanceof Error && steps.patient !== true && steps.together !== true) {
        results.set(name, steps.leave(name, look.message, true));
      }
      reasons.set(name, look === null ? null : typeof look === "string" ? look : look.message);
    }
    const idle = known.filter((name) => looks.get(name) === null);
    return steps.together === true && idle.length < known.length ? [] : idle;
  };
  const actOn = async (idle: string[]): Promise<void> => {
    try {
      await withWorkspaceLifecycle(
        context,
        async () => {
          const still = await ready(idle);
          const acted = still.length ? await steps.act(context, still) : [];
          for (const [name, result] of acted) {
            results.set(name, result);
          }
        },
        actWaitSeconds(ports),
      );
    } catch (error) {
      if (!(error instanceof LifecycleBusy)) {
        throw error;
      }
      idle.forEach((name) => results.set(name, steps.leave(name, error.message, false)));
    }
  };
  const pending = () => names.filter((name) => !results.has(name));
  /* eslint-disable no-await-in-loop -- Each round follows the one before. */
  while (pending().length) {
    const waited = clock.now() - began;
    // Without a look, the lock comes first, because the list can change until then.
    const idle = steps.look ? await ready(pending()) : pending();
    if (idle.length) {
      await actOn(idle);
    }
    if (waited >= IDLE_WAIT_MS && steps.patient !== true) {
      for (const name of pending()) {
        const reason = reasons.get(name) ?? null;
        results.set(
          name,
          reason === null && steps.together === true
            ? steps.leave(name, "Another session stayed busy", false)
            : steps.leave(name, `Still busy after 10 minutes: ${reason ?? BUSY}`, true),
        );
      }
      break;
    }
    if (pending().length) {
      if (waited >= NOTICE_MS) {
        for (const name of pending().filter(
          (other) =>
            !noticed.has(other) && !(steps.together === true && reasons.get(other) === null),
        )) {
          noticed.add(name);
          const label = sessionLabel(sessionEntry(context.sessionList, name));
          ports.notice?.(`waiting for ${label}: ${reasons.get(name) ?? BUSY}`);
        }
      }
      await clock.sleep(POLL_MS);
    }
  }
  /* eslint-enable no-await-in-loop */
  return names.map((name) => results.get(name)!);
}
