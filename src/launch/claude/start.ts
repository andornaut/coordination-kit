// Claude's start: answer the dialogs of the launched sessions, verify each one's group, move it to
// its working directory and send it its startup instructions.
import { errorMessage } from "../../core/errors.ts";
import type { Harness } from "../../registry/schema.ts";
import type { Work } from "../coordination.ts";
import { owedInstructions } from "../instructions/owedInstructions.ts";
import {
  classifyPane,
  joinReasons,
  promptReason,
  trustSelection,
  unfinishedReason,
} from "../panes/prompt.ts";
import { type ProblemCode, problemCodeOf, startCommand } from "../problems.ts";
import { sessionEntry } from "../sessionList.ts";
import type { SessionContext } from "../sessions/context.ts";
import { endedAtLaunch, instructMoved } from "../sessions/launch.ts";
import { isStopped } from "../sessions/plan.ts";
import type { Trust } from "../sessions/trust.ts";
import type { Regrouped, StartResult } from "../types.ts";
import { arriveIn, establishClaude, moveSession, openPane } from "./grouping.ts";
import { FrontendExited, type PanePorts, StepFailed } from "./pane.ts";

/** The outcome of an answered channels prompt. */
const CONFIRMED = "channel prompt confirmed";

interface PromptItem extends Pick<StartResult, "address" | "harness" | "name"> {
  pane: string;
  /**
   * Answer the directory-trust prompt, or throw why not. Without it, the prompt blocks the session.
   */
  answerTrust?: () => Promise<void>;
  confirmed?: boolean;
  done?: boolean;
  blocked?: string;
  problemCode?: ProblemCode | undefined;
}

async function promptStep(ports: PanePorts, item: PromptItem): Promise<PromptItem> {
  let text;
  try {
    const ended = endedAtLaunch(ports.tmux, item);
    if (ended !== null) {
      return { ...item, done: true, blocked: ended };
    }
    text = ports.tmux(["capture-pane", "-p", "-t", item.pane]);
  } catch {
    return { ...item, done: true, blocked: "Launched pane is unavailable" };
  }
  const kind = classifyPane(text);
  if (item.confirmed) {
    return kind === "channels" ? item : { ...item, done: true };
  }
  if (kind === "channels") {
    ports.tmux(["send-keys", "-t", item.pane, "Enter"]);
    return { ...item, confirmed: true };
  }
  if (kind === "trust" && item.answerTrust) {
    try {
      await item.answerTrust();
      return item;
    } catch (error) {
      const problemCode = problemCodeOf(error);
      return { ...item, done: true, blocked: errorMessage(error), problemCode };
    }
  }
  return kind === "none" ? item : { ...item, done: true, blocked: promptReason(kind, item, true) };
}

export async function confirmChannelPrompts(
  ports: PanePorts,
  timeoutMs: number,
  items: PromptItem[],
): Promise<PromptItem[]> {
  let deadline = ports.now() + timeoutMs;
  let pending = items.map((item) => ({ ...item }));
  const finished = [];
  while (pending.length) {
    const before = ports.now();
    const steps: PromptItem[] = [];
    for (const item of pending) {
      // eslint-disable-next-line no-await-in-loop
      steps.push(await promptStep(ports, item));
    }
    // The time that the user takes to answer does not count.
    deadline += ports.now() - before;
    pending = steps;
    finished.push(...pending.filter((item) => item.done));
    pending = pending.filter((item) => !item.done);
    if (!pending.length) {
      break;
    }
    if (ports.now() >= deadline) {
      for (const item of pending) {
        finished.push({
          ...item,
          blocked: item.confirmed
            ? "Channel prompt still shown after confirmation"
            : "Channel prompt not observed before the timeout",
        });
      }
      break;
    }
    // eslint-disable-next-line no-await-in-loop
    await ports.sleep(1000);
  }
  return finished;
}

/**
 * The running Claude session NAME that an earlier start did not finish: it waits at the channels or
 * a trust dialog, is not in its working directory, or did not get its instructions. It goes on from
 * there like a launched one.
 */
export function unfinishedClaude(
  { observe, ports, sessionList, stateDir }: SessionContext,
  work: Work,
  name: string,
): Partial<StartResult> | null {
  const { conversation, cwd, harness } = sessionEntry(sessionList, name);
  const session = harness === "claude" ? observe(name) : undefined;
  // Only a session whose frontend is verified has a directory.
  if (!session?.pane || session.frontendCwd === undefined) {
    return null;
  }
  const { launchCwd, pane, tmuxSession } = session;
  const text = ports.tmux(["capture-pane", "-p", "-J", "-t", pane]);
  const kind = classifyPane(text);
  const launching = kind === "channels" || trustSelection(text, launchCwd ?? cwd) !== null;
  const stranded =
    session.frontendCwd !== cwd && (kind === "none" || trustSelection(text, cwd) !== null);
  const owed = owedInstructions(stateDir, conversation);
  return launching || stranded || (owed && kind === "none")
    ? {
        state: "live",
        action: "continued",
        pane,
        ...(tmuxSession ? { tmuxSession } : {}),
        work: owed ?? work,
        ...(launchCwd ? { launchCwd } : {}),
        ...(launching ? {} : { prompt: CONFIRMED }),
      }
    : null;
}

function mergePrompts(results: StartResult[], prompts: PromptItem[]): StartResult[] {
  return results.map((result) => {
    const prompt = prompts.find(({ name }) => name === result.name);
    if (!prompt) {
      return result;
    }
    return prompt.blocked
      ? {
          ...result,
          state: "blocked",
          reason: prompt.blocked,
          ...(prompt.problemCode ? { problemCode: prompt.problemCode } : {}),
        }
      : { ...result, prompt: CONFIRMED };
  });
}

/** How long start waits for a verified session, and then for a prompt it can type in. */
const READY_TIMEOUT_MS = 30000;

/**
 * Verify the group of a launched session, move it to its working directory, and then send it its
 * startup instructions. The group is the repository of the directory in which the session
 * registers, so it comes before the move. A session that does not arrive is blocked and preserved.
 * One whose group is not verified still moves.
 */
async function reachWorkingDirectory(
  context: SessionContext,
  result: StartResult,
  trust: Trust,
): Promise<StartResult> {
  const { launchCwd, name, work } = result;
  const { cwd } = sessionEntry(context.sessionList, name);
  const pane = openPane(context, result);
  let established: Regrouped | undefined;
  try {
    const session = await pane.until(READY_TIMEOUT_MS, () =>
      pane.directory() === null ? null : pane.session,
    );
    if (!session) {
      throw new StepFailed("The session could not be verified");
    }
    const continued = result.action === "continued";
    if (continued && pane.trustSelection(cwd)) {
      await arriveIn(pane, cwd, trust);
    }
    established = await establishClaude(context, session, result.created);
    await moveSession(pane, cwd, READY_TIMEOUT_MS, continued, trust);
  } catch (error) {
    const exited = error instanceof FrontendExited;
    const ownCode = problemCodeOf(error);
    return {
      ...result,
      ...(established ? { group: established.group } : {}),
      ...(established?.busy ? { busy: true } : {}),
      state: "blocked",
      problemCode:
        exited && launchCwd
          ? "working-directory-not-reached"
          : (ownCode ?? pane.session?.problemCode ?? "session-blocked"),
      reason: exited
        ? `The session ended before it ${launchCwd ? "reached its working directory" : "was ready"}. ` +
          `Run ${startCommand(result)}`
        : ownCode
          ? errorMessage(error)
          : joinReasons(
              result,
              pane.session?.reason,
              unfinishedReason(errorMessage(error), result),
            ),
    };
  }
  const moved = { ...result };
  delete moved.reason;
  const { action, group, reason } = established;
  // A group that is not verified is a problem of its own.
  if (action === "failed" && group.state === "verified") {
    moved.regroup = { at: new Date(context.ports.now()).toISOString(), action, reason: reason! };
  }
  return {
    ...moved,
    group,
    ...(established.busy ? { busy: true } : {}),
    state: "live",
    startupMessage: await instructMoved(
      context,
      name,
      work ?? { items: [], lost: [] },
      context.launchReason,
    ),
  };
}

/** Answer the dialogs of the launched Claude sessions, and move each to its working directory. */
export async function settleClaude(
  context: SessionContext,
  launched: StartResult[],
  trusts: Map<Harness, Trust>,
): Promise<StartResult[]> {
  const { sessionList, settings } = context;
  const prompts = await confirmChannelPrompts(
    context.ports,
    60000,
    launched.flatMap(({ action, address, harness, launchCwd, name, pane, prompt, state }) => {
      const launching = ["continued", "created", "started"].includes(String(action));
      if (!launching || prompt !== undefined || harness !== "claude" || !pane) {
        return [];
      }
      const now = state === "blocked" ? context.observe(name) : undefined;
      if (now && isStopped(now) && !now.shell) {
        // It ended right after its launch, so it shows no prompt.
        return [];
      }
      const directory = launchCwd ?? sessionEntry(sessionList, name).cwd;
      const claude = openPane(context, { address, harness, name, pane });
      const answerTrust = () => claude.answerTrust(trusts.get(harness)!, directory);
      return [{ address, harness, name, pane, answerTrust }];
    }),
  );
  return Promise.all(
    mergePrompts(launched, prompts).map((result) =>
      result.prompt !== undefined &&
      (result.launchCwd || settings.claude.remoteControl || result.action === "continued")
        ? reachWorkingDirectory(context, result, trusts.get(result.harness)!)
        : result,
    ),
  );
}
