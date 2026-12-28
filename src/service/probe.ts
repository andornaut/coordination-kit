// Whether the user's wake service answers, and whether it speaks a protocol of this kit.
import { connect } from "node:net";

import {
  commonProtocol,
  PROTOCOLS,
  readLines,
  servicePath,
  type ServiceStatus,
} from "../../extensions/pi-roam/service.ts";

const PROBE_MS = 2_000;

export interface ServiceProbe {
  readonly socket: string;
  readonly state: "running" | "incompatible" | "unreachable";
  /** The version and protocols that the service gives, null when it does not answer. */
  readonly version: string | null;
  readonly protocols: readonly number[] | null;
  /** The protocols that this kit speaks. */
  readonly clientProtocols: readonly number[];
  /** Null unless it runs. */
  readonly status: ServiceStatus | null;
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
        probe = { ...probe, state: "running", status: value as unknown as ServiceStatus };
        socket.end();
        return;
      }
      if (typeof value.version !== "string" || !Array.isArray(value.protocols)) {
        socket.destroy();
        return;
      }
      probe = { ...probe, protocols: value.protocols as number[], version: value.version };
      const protocol = commonProtocol(value);
      if (protocol === null) {
        probe = { ...probe, state: "incompatible" };
        socket.end();
      } else {
        socket.write(`${JSON.stringify({ protocol, status: true })}\n`);
      }
    });
  });
}
