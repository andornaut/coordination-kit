// `service run`, `service show` and `service unit`: the user's wake service, one for all workspaces.
import { fstatSync } from "node:fs";
import { homedir } from "node:os";

import { servicePath } from "../../extensions/pi-roam/service.ts";
import { EXIT_OK, type Handler, type Io, type Problem } from "../core/cli/io.ts";
import { VERSION } from "../core/cli/version.ts";
import { probeService, type ServiceProbe } from "../service/probe.ts";
import { ServiceRunning, startService } from "../service/server.ts";
import { ReasonedStoreError, StoreError } from "../store/types.ts";
import { fail, parseOptions, verbFamily } from "./args.ts";
import { SPECS } from "./spec.ts";

const isMac = process.platform === "darwin";
/** The log of the service that launchd runs. */
const LOG_FILE = "~/Library/Logs/coordination-kit.log";

/** Until SIGTERM or SIGINT. */
const stopped = (): Promise<void> =>
  new Promise((done) => {
    process.once("SIGTERM", () => done());
    process.once("SIGINT", () => done());
  });

/** Whether stderr is the systemd journal, and not a variable that an ancestor's journal left. */
function writesToJournal({ JOURNAL_STREAM: stream }: NodeJS.ProcessEnv): boolean {
  if (stream === undefined) {
    return false;
  }
  const { dev, ino } = fstatSync(2);
  return stream === `${dev}:${ino}`;
}

/** TEXT as log lines. The journal reads the severity LEVEL from a prefix of each line. */
export const logLines = (level: 3 | 4 | 6, text: string, journal: boolean): string =>
  text
    .trimEnd()
    .split("\n")
    .map((line) => `${journal ? `<${level}>` : ""}${line}\n`)
    .join("");

export const serviceRun: Handler = async (io, _root, args) => {
  const journal = writesToJournal(process.env);
  try {
    parseOptions(SPECS["service run"].options, args);
    const path = servicePath();
    const service = await startService({
      // The service logs only failures, which it tries again.
      log: (line) => io.err(logLines(4, line, journal)),
      path,
      version: VERSION,
    }).catch((error: unknown) => {
      throw error instanceof ServiceRunning
        ? new ReasonedStoreError("service-running", error.message)
        : error;
    });
    io.err(logLines(6, `coordination-kit ${VERSION} serves wakes at ${path}`, journal));
    await stopped();
    await service.close();
    return EXIT_OK;
  } catch (error) {
    return fail({ ...io, err: (text) => io.err(logLines(3, text, journal)) }, error, "service run");
  }
};

const numbers = (protocols: readonly number[] | null) => (protocols ?? []).join(", ");

/** What is wrong with the service, for `status` and `check`; null while it serves this kit. */
function serviceProblem({ clientProtocols, protocols, socket, state, version }: ServiceProbe) {
  switch (state) {
    case "running":
      return null;
    case "incompatible":
      return {
        code: "wake-service-incompatible",
        message:
          `the wake service ${version} speaks protocol ${numbers(protocols)}, and this kit ` +
          `${VERSION} speaks ${numbers(clientProtocols)}, so no session is woken. ` +
          "Install the newer of the two for the service, and restart it",
        subject: "service",
      };
    default:
      return {
        code: "wake-service-unreachable",
        message:
          `no wake service answers at ${socket}, so no Claude, Pi or Pi Roam session is woken. ` +
          "Start it; service unit prints the file with which the system runs it, and " +
          `${isMac ? LOG_FILE : "journalctl --user -u coordination-kit"} shows its log`,
        subject: "service",
      };
  }
}

/** The problem of the service, when one of `sessions` is woken through it. */
export async function serviceProblems(
  sessions: readonly { readonly harness: string }[],
): Promise<Problem[]> {
  if (!sessions.some(({ harness }) => ["claude", "pi", "pi-roam"].includes(harness))) {
    return [];
  }
  const problem = serviceProblem(await probeService(process.env));
  return problem === null ? [] : [problem];
}

export const serviceShow: Handler = verbFamily((io) => io)(
  "service show",
  {},
  async () => probeService(process.env),
  (probe) => {
    const problem = serviceProblem(probe);
    return problem === null
      ? `The wake service ${probe.version} runs since ${probe.status!.startedAt}\n` +
          `Protocol: ${numbers(probe.protocols)}, this kit ${numbers(probe.clientProtocols)}\n` +
          `Sessions connected: ${probe.status!.subscriptions}\n`
      : `${problem.message[0]!.toUpperCase()}${problem.message.slice(1)}\n`;
  },
  [],
  ({ state }) => (state === "running" ? undefined : "problems"),
);

/** A word of ExecStart, where systemd expands `%` and `$` and splits at spaces. */
const unitWord = (word: string): string =>
  `"${word.replaceAll("%", "%%").replaceAll("$", "$$$$").replaceAll(/["\\]/gu, "\\$&")}"`;

/** The systemd user unit that runs COMMAND. */
export const systemdUnit = (command: readonly string[]): string =>
  [
    "[Unit]",
    "Description=Coordination Kit wake service",
    "",
    "[Service]",
    `ExecStart=${command.map(unitWord).join(" ")}`,
    "Restart=always",
    "RestartSec=2",
    "SyslogIdentifier=coordination-kit",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");

const xmlString = (text: string): string =>
  `<string>${text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</string>`;

/** The launchd agent that runs COMMAND for the user whose home directory is HOME. */
export const launchAgent = (command: readonly string[], home: string): string =>
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  ${xmlString("coordination-kit")}`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...command.map((word) => `    ${xmlString(word)}`),
    "  </array>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <true/>",
    "  <key>ThrottleInterval</key>",
    "  <integer>2</integer>",
    "  <key>StandardErrorPath</key>",
    `  ${xmlString(LOG_FILE.replace("~", home))}`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");

export const serviceUnit: Handler = (io: Io, _root, args) => {
  try {
    parseOptions(SPECS["service unit"].options, args);
    if (io.entry === undefined) {
      throw new StoreError("extension-unavailable");
    }
    const command = [process.execPath, io.entry, "service", "run"];
    io.out(isMac ? launchAgent(command, homedir()) : systemdUnit(command));
    return EXIT_OK;
  } catch (error) {
    return fail(io, error, "service unit");
  }
};
