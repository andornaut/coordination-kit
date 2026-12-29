// `session start`, `session stop`, `session restart`, `session regroup`, `session instruct` and
// `session observe`.
import { randomUUID } from "node:crypto";

import { isOneOff, parseAddress, sessionLabel } from "../../core/address.ts";
import type { Handler, Io, Rendered } from "../../core/cli/io.ts";
import { titled } from "../../core/cli/text.ts";
import type { Options } from "../../core/cli/usage.ts";
import { EFFORTS, type ModelConfig } from "../../core/configuration/launch.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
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
  type Selection,
  type StartRequest,
  type SystemPorts,
  taskBody,
} from "../../launch/index.ts";
import { registeredRecipient } from "../../store/addresses.ts";
import { checkBody } from "../../store/messages/messages.ts";
import type { LeadOutput } from "../../store/sessions/service.ts";
import {
  type Asked,
  fileText,
  harnessName,
  required,
  text,
  Usage,
  type Values,
  verbFamily,
  wellFormed,
} from "../args.ts";
import { refuseTakenProjects } from "../namedWorkspace.ts";
import type { SessionLookup } from "../sessionLookup.ts";
import { leadText } from "../sessionText.ts";
import { storeContext } from "../store/context.ts";
import { workRef } from "../workContext.ts";
import { refuseArriving } from "../workspaceMove.ts";
import { launchPorts } from "./coordination.ts";
import { endingItems } from "./itemEnd.ts";
import {
  INSTRUCT_OPTIONS,
  OBSERVE_OPTIONS,
  REGROUP_OPTIONS,
  START_OPTIONS,
  STOP_OPTIONS,
} from "./options.ts";

/** The sessions that the arguments select; none means every one. */
function selection(values: Values, addresses: readonly string[]): Selection {
  const harness = text(values, "harness");
  return {
    addresses: [...new Set(addresses)],
    names: [],
    ...(harness === undefined ? {} : { harness: harnessName(harness) }),
  };
}

/** As `selection`, for a command that needs `--all` to select every session. */
function explicitSelection(values: Values, addresses: readonly string[]): Selection {
  const selected = selection(values, addresses);
  const some = addresses.length > 0 || selected.harness !== undefined;
  if (values.all === true && some) {
    throw new Usage("--all cannot be combined with ADDRESS or --harness");
  }
  if (values.all !== true && !some) {
    throw new Usage("ADDRESS, --harness or --all is required");
  }
  return selected;
}

/** A report as text, after what a start did to the leads. */
function reportText(report: LaunchReport, _find: SessionLookup, { about }: Asked): Rendered {
  const { err, out } = causeText(report, about);
  const { leads = [] } = report as Partial<LeadOutput>;
  return { err, out: (leads.length === 0 ? "" : leadText({ leads })) + out };
}

/** The model and effort that the command line gives the sessions it creates. */
function modelChoice({ effort, model }: Values): ModelConfig {
  return {
    ...(effort === undefined
      ? {}
      : {
          effort: wellFormed(
            "--effort",
            effort as string,
            (level) => (EFFORTS as readonly string[]).includes(level),
            EFFORTS.join(", "),
          ) as NonNullable<ModelConfig["effort"]>,
        }),
    ...(model === undefined
      ? {}
      : { model: wellFormed("--model", model as string, /^\S(?:.*\S)?$/u, "a nonempty line") }),
  };
}

/**
 * What the command line gives to one new one-off session, or nothing: a task or a work item. A task that
 * no message can carry is refused before anything starts.
 */
function oneOffOf(
  ports: LaunchPorts,
  root: string,
  values: Values,
  { addresses, harness }: Selection,
  cwd: string,
): Pick<StartRequest, "task" | "work"> {
  const given = ["task", "task-file", "work"].filter((name) => values[name] !== undefined);
  const [option] = given;
  if (values.reassign === true && values.work === undefined) {
    throw new Usage("--reassign needs --work");
  }
  if (option === undefined) {
    return {};
  }
  if (given.length > 1) {
    throw new Usage("give one of --task, --task-file and --work");
  }
  const named = option === "work" ? "--work" : "--task";
  if (harness === undefined || addresses.length !== 1) {
    throw new Usage(`${named} needs --harness and one ADDRESS`);
  }
  if (values.lead === true) {
    throw new Usage(`${named} cannot be combined with --lead`);
  }
  if (harness === "vibe") {
    throw new Usage(`${named} cannot use vibe, which no message wakes`);
  }
  if (option === "work") {
    const item = workRef("--work", text(values, "work")!);
    const { project } = parseAddress(addresses[0]!);
    return {
      work: {
        item: item.includes(":") ? item : `${project}:${item}`,
        reassign: values.reassign === true,
      },
    };
  }
  const task = text(values, "task") ?? fileText(cwd, "--task-file", text(values, "task-file")!);
  if (task.trim() === "") {
    throw new Usage("the task is blank");
  }
  const role = registeredRecipient(loadLayout(root), addresses[0]!, "address-unknown");
  // The body for the operator is the longer one.
  checkBody(taskBody(ports, { id: randomUUID(), role, root, task }, false));
  return { task };
}

/** The handlers, with `system` in place of the real processes, tmux and harnesses in a test. */
export function sessionCommands(system: SystemPorts = {}) {
  const portsOf = (io: Io, root: string): LaunchPorts => ({
    ...launchPorts(io, root),
    ...(io.format === "json" ? {} : { notice: (line: string) => io.err(`${line}\n`) }),
    ...system,
  });
  const verb = verbFamily((io, root) => ({
    io,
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
      io: Io,
    ) => Promise<LaunchReport>,
  ): Handler =>
    verb(
      command,
      options,
      ({ io, ports, root }, values, addresses) => {
        // `PROJECT/task-N` is a task of the default role.
        const stored = addresses.map((address) =>
          isOneOff(address)
            ? registeredRecipient(loadLayout(root), address, "address-unknown")
            : address,
        );
        return action(ports, root, values, stored, io);
      },
      reportText,
      ["[ADDRESS...]"],
      ({ ok }) => (ok ? undefined : "problems"),
    );
  /** Refuse to start sessions whose addresses name roles of two workspaces, or before a move there ends. */
  const refuseShared = (root: string, addresses: readonly string[]) => {
    refuseArriving(root);
    const { projects } = loadLayout(root).config;
    const named = addresses.map((address) => address.split("/")[0]!);
    refuseTakenProjects(
      Object.keys(projects).filter((id) => named.length === 0 || named.includes(id)),
      [root],
      "rename the project in one of them with project rename",
    );
  };
  const stopRequest = (root: string, values: Values, addresses: readonly string[]) => ({
    ...explicitSelection(values, addresses),
    all: values.all === true,
    now: values.now === true,
    root,
  });
  return {
    sessionInstruct: sessions(
      "session instruct",
      INSTRUCT_OPTIONS,
      (ports, root, values, addresses) =>
        runInstruct(ports, { ...explicitSelection(values, addresses), root }),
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
      ({ address, pane, state }, _find, { about }) =>
        `${address === undefined ? titled(pane, about) : sessionLabel({ address, harness: "codex" })}: ${state}\n`,
      [],
      ({ state }) => (state === "unverified" ? "problems" : undefined),
    ),
    sessionRegroup: sessions("session regroup", REGROUP_OPTIONS, (ports, root, values, addresses) =>
      runRegroup(ports, { ...explicitSelection(values, addresses), root }),
    ),
    sessionRestart: sessions("session restart", STOP_OPTIONS, (ports, root, values, addresses) => {
      const request = stopRequest(root, values, addresses);
      refuseShared(root, addresses);
      return runRestart(ports, request);
    }),
    sessionStart: sessions("session start", START_OPTIONS, (ports, root, values, addresses, io) => {
      const selected = selection(values, addresses);
      const lead = values.lead === true;
      if (lead && selected.harness === undefined) {
        throw new Usage("--lead needs --harness");
      }
      const choice = modelChoice(values);
      if (Object.keys(choice).length > 0 && selected.harness === undefined) {
        throw new Usage("--model and --effort need --harness");
      }
      const oneOff = oneOffOf(ports, root, values, selected, io.cwd);
      const trust = [...new Set((values.trust as string[] | undefined) ?? [])];
      refuseShared(root, addresses);
      const start = async (addressed: Selection) =>
        runStart(ports, { ...addressed, ...oneOff, choice, lead, root, trust });
      if (oneOff.work === undefined) {
        return start(selected);
      }
      const context = storeContext(io, root);
      const role = registeredRecipient(context.layout, addresses[0]!, "address-unknown");
      return endingItems(io, context, system, async () =>
        start({ ...selected, addresses: [role] }),
      );
    }),
    sessionStop: sessions("session stop", STOP_OPTIONS, (ports, root, values, addresses) =>
      runStop(ports, stopRequest(root, values, addresses)),
    ),
  };
}
