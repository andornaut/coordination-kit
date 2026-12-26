// `coordination-kit status [ADDRESS...]`: what waits for the user, which sessions run, and what is
// live, in progress and next for each project. The report always prints, and what a source could
// not tell is unknown in it. It exits 1 when a source could not be read, whatever the report found.
import { existsSync } from "node:fs";

import { command } from "../core/cli/command.ts";
import type { Handler, Io, Problem } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { errorMessage } from "../core/errors.ts";
import { localGit } from "../core/git.ts";
import { type LaunchObservation, observeStatus, type SystemPorts } from "../launch/index.ts";
import type { SessionRecord } from "../registry/schema.ts";
import { sessionsAt } from "../registry/sessions.ts";
import { readRegistry } from "../registry/store.ts";
import { collectStatus, selectedRoles, type StatusReport } from "../status/collect.ts";
import { statusSessions } from "../status/sessions.ts";
import { verbFamily } from "./args.ts";
import { coordinationOf } from "./launch/coordination.ts";
import { sessionChecks } from "./sessionCheck.ts";
import { STATUS_INSTRUCTIONS, STATUS_OPTIONS } from "./statusInstructions.ts";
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
 * A socket that exists and does not answer is a source that could not be read.
 */
const noCodexServer = ({ code, subject = "" }: Problem): boolean =>
  code === "codex-socket-unavailable" && !existsSync(subject);

/**
 * The commands that follow from the report. `lost` names the Codex sessions without a conversation,
 * which `session start` refuses: another session replaces each. `unused` says that the workspace has
 * no session yet.
 */
function nextSteps(
  io: Io,
  { addresses, root, sessions, wakes }: StatusReport,
  open: readonly string[],
  lost: ReadonlySet<string>,
  unused: boolean,
): string[] {
  // A start opens a terminal for a Codex conversation that only the app server has.
  const startable = sessions.filter(
    ({ harness, state }) => state === "stopped" || (state === "unknown" && harness === "codex"),
  );
  const replaced = startable
    .filter(({ name }) => lost.has(name))
    .flatMap(({ address, name }) => [
      `session remove ${name}`,
      `session start ${address} --harness codex`,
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
  readonly next: readonly string[];
  readonly instructions: string;
};

/** The handler, with `system` in place of the real processes, tmux and harnesses in a test. */
export function statusCommand(system: SystemPorts = {}): Handler {
  const report = verbFamily((io, root) => ({ io, root }))(
    "status",
    {},
    async ({ io, root }, _values, addresses): Promise<Status> => {
      const layout = loadLayout(root);
      const roles = selectedRoles(layout, addresses);
      const registry = readRegistry(layout);
      const members = roles.flatMap((address) =>
        sessionsAt(registry, address).map((record, index) => ({ lead: index === 0, record })),
      );
      const records = members.map(({ record }) => record);
      const ports = {
        env: io.env,
        ...(io.entry === undefined ? {} : { entry: io.entry }),
        ...system,
        coordination: coordinationOf(io, root),
      };
      // Both wait on other processes. Git, which blocks this one, comes after them.
      const [checks, seen] = await Promise.all([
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
      ]);
      const collected = collectStatus(localGit(io.env), layout, addresses, {
        deliveries: seen.deliveries,
        problems: [...checks.problems.filter((found) => !noCodexServer(found)), ...seen.problems],
        runner: seen.runner,
        sessions: statusSessions(
          members.map(({ lead, record }) => ({ ...facts(record), lead })),
          seen.sessions,
          new Map(checks.sessions.map(({ record, run }) => [record.name, run])),
        ),
        warnings: [...checks.problems.filter(noCodexServer), ...checks.warnings],
      });
      return {
        ...collected,
        instructions: `To report this to the user, run ${command(io.entry, layout.root, "status --instructions")}`,
        next: nextSteps(
          io,
          collected,
          seen.open,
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
  return (io, root, args) =>
    (args.includes("--instructions") ? statusInstructions : report)(io, root, args);
}

/** `status --instructions` reads nothing, so it answers in any directory. */
const statusInstructions = verbFamily(() => null)(
  "status",
  STATUS_OPTIONS,
  () => ({ instructions: STATUS_INSTRUCTIONS, schema: 1 }),
  ({ instructions }) => instructions,
);
