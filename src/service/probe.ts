// Whether the user's wake service answers, and whether it speaks a protocol of this kit.
import { connect } from "node:net";

import {
  commonProtocol,
  PROTOCOLS,
  readLines,
  servicePath,
  type ServiceStatus,
} from "../../extensions/pi-roam/service.ts";
import type { Json } from "../core/validate.ts";

const PROBE_MS = 2_000;

export interface ServiceProbe {
  readonly socket: string;
  readonly state: "running" | "incompatible" | "unreachable";
  /** Keep the version and protocols from a valid greeting even if the status request fails. */
  readonly version: string | null;
  readonly protocols: readonly number[] | null;
  /** The protocols that this kit speaks. */
  readonly clientProtocols: readonly number[];
  /** Only a valid status reply establishes the running state. */
  readonly status: ServiceStatus | null;
}

function isProtocolList(value: unknown): value is number[] {
  return Array.isArray(value) && value.every(Number.isSafeInteger);
}

function isStatus(value: Json): value is Json & ServiceStatus {
  const { pid, startedAt, subscriptions } = value;
  return (
    typeof pid === "number" &&
    Number.isSafeInteger(pid) &&
    pid > 0 &&
    typeof startedAt === "string" &&
    Number.isFinite(Date.parse(startedAt)) &&
    typeof subscriptions === "number" &&
    Number.isSafeInteger(subscriptions) &&
    subscriptions >= 0
  );
}

export function probeService(env: NodeJS.ProcessEnv): Promise<ServiceProbe> {
  const path = servicePath(env);
  let probe: ServiceProbe = {
    clientProtocols: PROTOCOLS,
    protocols: null,
    socket: path,
    state: "unreachable",
    status: null,
    version: null,
  };
  return new Promise((done) => {
    const socket = connect(path);
    socket.setTimeout(PROBE_MS, () => socket.destroy());
    socket.on("error", () => undefined);
    socket.on("close", () => done(probe));
    readLines(socket, (value) => {
      if (probe.version !== null) {
        if (isStatus(value)) {
          probe = { ...probe, state: "running", status: value };
        }
        socket.destroy();
        return;
      }
      if (
        value.service !== "coordination-kit" ||
        typeof value.version !== "string" ||
        !isProtocolList(value.protocols)
      ) {
        socket.destroy();
        return;
      }
      probe = { ...probe, protocols: value.protocols, version: value.version };
      const protocol = commonProtocol(value);
      if (protocol === null) {
        probe = { ...probe, state: "incompatible" };
        socket.destroy();
      } else {
        socket.write(`${JSON.stringify({ protocol, status: true })}\n`);
      }
    });
  });
}
