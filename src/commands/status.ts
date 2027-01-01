// `coordination-kit status [ADDRESS...]`: what waits for the user, which sessions run, and what is
// live, in progress and next for each project. The report always prints, and what a source could
// not tell is unknown in it. It exits 1 when a source could not be read, whatever the report found.
import { lstatSync } from "node:fs";
import { join } from "node:path";

import { claudeArchived } from "../adapters/claude/archive.ts";
import { lastAct } from "../adapters/shared/kitAct.ts";
import { sessionArgs } from "../core/address.ts";
import { command } from "../core/cli/command.ts";
import type { Handler, Io, Problem } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { errorMessage } from "../core/errors.ts";
import { localGit } from "../core/git.ts";
import { type LaunchObservation, observeStatus, type SystemPorts } from "../launch/index.ts";
import type { SessionRecord } from "../registry/schema.ts";
import { isLead, sessionsAt, withOneOffs } from "../registry/sessions.ts";
import { readRegistry } from "../registry/store.ts";
import { collectStatus, selectedRoles, type StatusReport } from "../status/collect.ts";
import { withPullRequests } from "../status/pullRequests.ts";
import { statusSessions } from "../status/sessions.ts";
import { verbFamily } from "./args.ts";
import { coordinationOf } from "./launch/coordination.ts";
import { lostState } from "./lostState.ts";
import { serviceProblems } from "./service.ts";
import { sessionChecks } from "./sessionCheck.ts";
import { statusText } from "./statusText.ts";

/** What `source` found, or `without` it and the problem `code`. */
async function read<T extends { readonly problems: readonly Problem[] }>(
  source: () => Promise<T>,
  code: string,
  without: T,
): Promise<T> {
  try {
    return await source();
  } catch (error) {
    const problem = { code, message: errorMessage(error), subject: "sessions" };
    return { ...without, problems: [problem] };
  }
}

/** What is left when the launch layer fails: the runner and what is live are unknown. */
const UNOBSERVED: LaunchObservation = {
  changing: false,
  deliveries: null,
  open: [],
  problems: [],
  runner: { status: "unavailable" },
  sessions: [],
};

const facts = ({ address, conversation, harness, name }: SessionRecord) => ({
  address,
  conversation,
  harness,
  name,
});

/**
 * Whether `problem` is only that no Codex app server runs, which is normal where nothing uses one.
 * A socket that exists and does not answer is a source that could not be read. Only a confirmed
 * missing path is absent; a permission or other I/O error keeps the problem.
 */
const noCodexServer = ({ code, subject = "" }: Problem): boolean => {
  if (code !== "codex-socket-unavailable") {
    return false;
  }
  try {
    return lstatSync(subject, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
};

/**
 * The commands that follow from the report. `lost` names the Codex sessions without a conversation,
 * which `session start` refuses: another session replaces each. `unused` says that the workspace has
 * no session yet. While another command changes sessions, it may do these itself.
 */
function nextSteps(
  io: Io,
  { addresses, sessions, wakes }: StatusReport,
  root: string,
  { changing, open }: LaunchObservation,
  lost: ReadonlySet<string>,
  unused: boolean,
): string[] {
  if (changing) {
    return [...open];
  }
  // A start opens a terminal for a Codex conversation that only the app server has.
  const startable = sessions.filter(
    ({ archived, harness, state }) =>
      archived !== true && (state === "stopped" || (state === "unknown" && harness === "codex")),
  );
  const replaced = startable
    .filter(({ name }) => lost.has(name))
    .flatMap((session) => [
      `session remove ${sessionArgs(session)}`,
      `session start ${sessionArgs(session)}`,
    ]);
  const started = startable.some(({ name }) => !lost.has(name))
    ? [["session start", ...addresses].join(" ")]
    : [];
  const first = unused ? ["session start --harness HARNESS"] : [];
  const steps = [...first, ...replaced, ...started];
  const next = steps.length === 0 && wakes.paused ? ["wake resume"] : steps;
  return [...next.map((args) => command(io.entry, root, args)), ...open];
}

/** A report with the next commands and, for an agent, the command that says how to report it. */
export type Status = StatusReport & {
  /** Whether a command that changes sessions is at work. */
  readonly changing: boolean;
  readonly next: readonly string[];
  readonly instructions: string;
};

/** The handler, with `system` in place of the real processes, tmux and harnesses in a test. */
export function statusCommand(system: SystemPorts = {}): Handler {
  return verbFamily((io, root) => ({ io, root }))(
    "status",
    {},
    async ({ io, root }, _values, addresses): Promise<Status> => {
      const layout = loadLayout(root);
      const registry = readRegistry(layout);
      const roles = withOneOffs(registry, selectedRoles(layout, addresses));
      const members = roles.flatMap((address) =>
        sessionsAt(registry, address).map((record) => ({ lead: isLead(registry, record), record })),
      );
      const records = members.map(({ record }) => record);
      const ports = {
        env: io.env,
        ...(io.entry === undefined ? {} : { entry: io.entry }),
        ...system,
        coordination: coordinationOf(io, root),
      };
      // Both wait on other processes. Git, which blocks this one, comes after them.
      const [checks, seen, service] = await Promise.all([
        read(() => sessionChecks(io.env, layout, records), "session-check-unavailable", {
          problems: [],
          sessions: [],
          warnings: [],
        }),
        read(
          () => observeStatus(ports, { addresses: roles, names: [], root }),
          "session-panes-unavailable",
          UNOBSERVED,
        ),
        serviceProblems(records),
      ]);
      const git = localGit(io.env);
      const report = collectStatus(git, layout, addresses, {
        deliveries: seen.deliveries,
        problems: [
          ...lostState(layout),
          ...service,
          ...checks.problems.filter((found) => !noCodexServer(found)),
          ...seen.problems,
        ],
        runner: seen.runner,
        sessions: statusSessions(
          members.map(({ lead, record }) => ({ ...facts(record), lead })),
          seen.sessions,
          new Map(checks.sessions.map(({ record, run }) => [record.name, run])),
        ).map((session) =>
          (session.harness === "claude" &&
            claudeArchived(io.env, layout.varDir, session.conversation)) ||
          // Only an archive stops a Pi Roam session, and `session stop` records its own.
          (session.harness === "pi-roam" &&
            session.state === "stopped" &&
            lastAct(join(layout.varDir, "launch"), session)?.act === "started")
            ? { ...session, archived: true as const }
            : session,
        ),
        warnings: [...checks.problems.filter(noCodexServer), ...checks.warnings],
      });
      const collected = await withPullRequests(io.env, git, layout, report);
      return {
        ...collected,
        changing: seen.changing,
        instructions: `To report this to the user, run ${command(io.entry, layout.root, "instructions show status")}`,
        next: nextSteps(
          io,
          collected,
          layout.root,
          seen,
          new Set(
            checks.sessions
              .filter(({ exists, record }) => record.harness === "codex" && exists === false)
              .map(({ record }) => record.name),
          ),
          registry.sessions.length === 0,
        ),
      };
    },
    statusText,
    ["[ADDRESS...]"],
    ({ complete }) => (complete ? undefined : "problems"),
  );
}
