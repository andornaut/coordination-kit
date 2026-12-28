// `service run`, `service show` and `service unit`: the user's wake service, one for all workspaces.
import { servicePath } from "../../extensions/pi-roam/service.ts";
import { EXIT_OK, type Handler, type Io, type Problem } from "../core/cli/io.ts";
import { VERSION } from "../core/cli/version.ts";
import { probeService, type ServiceProbe } from "../service/probe.ts";
import { ServiceRunning, startService } from "../service/server.ts";
import { ReasonedStoreError, StoreError } from "../store/types.ts";
import { fail, parseOptions, verbFamily } from "./args.ts";
import { SPECS } from "./spec.ts";

/** Until SIGTERM or SIGINT. */
const stopped = (): Promise<void> =>
  new Promise((done) => {
    process.once("SIGTERM", () => done());
    process.once("SIGINT", () => done());
  });

export const serviceRun: Handler = async (io, _root, args) => {
  try {
    parseOptions(SPECS["service run"].options, args);
    const path = servicePath();
    const service = await startService({
      log: (line) => io.err(`${line}\n`),
      path,
      version: VERSION,
    }).catch((error: unknown) => {
      throw error instanceof ServiceRunning
        ? new ReasonedStoreError("service-running", error.message)
        : error;
    });
    io.err(`coordination-kit ${VERSION} serves wakes at ${path}\n`);
    await stopped();
    await service.close();
    return EXIT_OK;
  } catch (error) {
    return fail(io, error, "service run");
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
          "Start it; service unit prints a systemd unit for it",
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

export const serviceUnit: Handler = (io: Io, _root, args) => {
  try {
    parseOptions(SPECS["service unit"].options, args);
    if (io.entry === undefined) {
      throw new StoreError("extension-unavailable");
    }
    io.out(
      [
        "[Unit]",
        "Description=Coordination Kit wake service",
        "",
        "[Service]",
        `ExecStart=${[process.execPath, io.entry, "service", "run"].map(unitWord).join(" ")}`,
        "Restart=always",
        "RestartSec=2",
        "",
        "[Install]",
        "WantedBy=default.target",
        "",
      ].join("\n"),
    );
    return EXIT_OK;
  } catch (error) {
    return fail(io, error, "service unit");
  }
};
