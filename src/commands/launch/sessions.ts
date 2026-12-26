// `crew start`, `crew stop`, `crew restart`, `crew regroup`, `crew instruct` and `session observe`, and
// `crew transfer`, which starts the session that a crew does not have.
import { resolveTargetList } from "../../core/address.ts";
import type { Handler, Io, Rendered } from "../../core/cli/io.ts";
import type { Options } from "../../core/cli/usage.ts";
import {
  causeText,
  type LaunchPorts,
  type LaunchReport,
  runInstruct,
  runObserve,
  runRegroup,
  runRestart,
  runStart,
  runStop,
  runTransfer,
  type Selection,
  type SystemPorts,
} from "../../launch/index.ts";
import { crewSessions } from "../../registry/crews.ts";
import { readRegistry } from "../../registry/store.ts";
import { storeTransfer, type TransferOutput } from "../../store/sessions/service.ts";
import {
  HARNESS_OPTIONS,
  harnessName,
  required,
  text,
  Usage,
  type Values,
  verbFamily,
  wellFormed,
} from "../args.ts";
import { transferText } from "../crewText.ts";
import { storeContext } from "../store/context.ts";
import { coordinationOf } from "./coordination.ts";
import {
  INSTRUCT_OPTIONS,
  OBSERVE_OPTIONS,
  REGROUP_OPTIONS,
  START_OPTIONS,
  STOP_OPTIONS,
} from "./options.ts";

const list = (values: Values, key: string): string[] => [
  ...new Set((values[key] as string[] | undefined) ?? []),
];

/** The sessions that the arguments select; none means every one. */
function selection(values: Values, addresses: readonly string[]): Selection {
  const harness = text(values, "harness");
  return {
    addresses: [...new Set(addresses)],
    names: list(values, "session"),
    ...(harness === undefined ? {} : { harness: harnessName(harness) }),
  };
}

/** As `selection`, for a command that needs `--all` to select every session. */
function explicitSelection(values: Values, addresses: readonly string[]): Selection {
  const selected = selection(values, addresses);
  const { harness, names } = selected;
  const some = addresses.length > 0 || names.length > 0 || harness !== undefined;
  if (values.all === true && some) {
    throw new Usage("--all cannot be combined with ADDRESS, --session or --harness");
  }
  if (values.all !== true && !some) {
    throw new Usage("ADDRESS, --session, --harness or --all is required");
  }
  return selected;
}

/** What a transfer did, with the report of its start when it started sessions. */
type Transfer = TransferOutput | (LaunchReport & TransferOutput);
const withStart = (result: Transfer): result is LaunchReport & TransferOutput => "ok" in result;

/** The handlers, with `system` in place of the real processes, tmux and harnesses in a test. */
export function sessionCommands(system: SystemPorts = {}) {
  const portsOf = (io: Io, root: string): LaunchPorts => ({
    env: io.env,
    ...(io.entry === undefined ? {} : { entry: io.entry }),
    ...system,
    coordination: coordinationOf(io, root),
  });
  const verb = verbFamily((io, root) => ({
    context: storeContext(io, root),
    ports: portsOf(io, root),
    root,
  }));
  /** A command that reports on the sessions which `action` selects. */
  const sessions = (
    command: string,
    options: Options,
    action: (
      ports: LaunchPorts,
      root: string,
      values: Values,
      addresses: readonly string[],
    ) => Promise<LaunchReport>,
  ): Handler =>
    verb(
      command,
      options,
      ({ ports, root }, values, addresses) => action(ports, root, values, addresses),
      causeText,
      ["[ADDRESS...]"],
      ({ ok }) => (ok ? undefined : "problems"),
    );
  const stopRequest = (root: string, values: Values, addresses: readonly string[]) => ({
    ...explicitSelection(values, addresses),
    all: values.all === true,
    now: values.now === true,
    root,
  });
  return {
    crewInstruct: sessions("crew instruct", INSTRUCT_OPTIONS, (ports, root, values, addresses) =>
      runInstruct(ports, { ...explicitSelection(values, addresses), root }),
    ),
    crewRegroup: sessions("crew regroup", REGROUP_OPTIONS, (ports, root, values, addresses) =>
      runRegroup(ports, {
        ...explicitSelection(values, addresses),
        root,
        whenIdle: values["when-idle"] === true,
      }),
    ),
    crewRestart: sessions("crew restart", STOP_OPTIONS, (ports, root, values, addresses) =>
      runRestart(ports, stopRequest(root, values, addresses)),
    ),
    crewStart: sessions("crew start", START_OPTIONS, (ports, root, values, addresses) => {
      const selected = selection(values, addresses);
      if (selected.harness !== undefined && selected.names.length > 0) {
        throw new Usage(
          "--harness creates sessions in a crew, so it cannot be combined with --session",
        );
      }
      return runStart(ports, { ...selected, root, trust: list(values, "trust") });
    }),
    crewStop: sessions("crew stop", STOP_OPTIONS, (ports, root, values, addresses) =>
      runStop(ports, stopRequest(root, values, addresses)),
    ),
    /** `crew transfer ADDRESS... --harness HARNESS`: the harness's session leads each crew addressed. */
    crewTransfer: verb(
      "crew transfer",
      HARNESS_OPTIONS,
      async ({ context, ports, root }, values, addresses): Promise<Transfer> => {
        const { config } = context.layout;
        const harness = harnessName(required(values, "harness"));
        const crews = resolveTargetList(config.apps, addresses);
        const registry = readRegistry(context.layout);
        const missing = crews.filter(
          (crew) => !crewSessions(registry, crew).some((session) => session.harness === harness),
        );
        // Without launch settings, the transfer refuses a crew that has no session of the harness.
        if (missing.length === 0 || config.launch === undefined) {
          return storeTransfer(context, { crews, harness });
        }
        const { leads, report } = await runTransfer(ports, { addresses: missing, harness, root });
        const others = crews.filter((crew) => !missing.includes(crew));
        const transferred = await storeTransfer(context, { crews: others, harness });
        return { ...report, crews: [...leads, ...transferred.crews], schema: 1 as const };
      },
      (result): Rendered => {
        const started = withStart(result) ? causeText(result) : { err: "", out: "" };
        return { err: started.err, out: started.out + transferText(result) };
      },
      ["ADDRESS..."],
      (result) => (withStart(result) && !result.ok ? "problems" : undefined),
    ),
    /** `session observe --pane ID`: the hook of a Codex pane runs it when the title changes. */
    sessionObserve: verb(
      "session observe",
      OBSERVE_OPTIONS,
      ({ ports, root }, values) =>
        runObserve(ports, {
          pane: wellFormed("--pane", required(values, "pane"), /^%\d+$/u, "a tmux pane ID, %N"),
          root,
        }),
      ({ pane, session, state }) => `${session ?? pane}: ${state}\n`,
      [],
      ({ state }) => (state === "unverified" ? "problems" : undefined),
    ),
  };
}
