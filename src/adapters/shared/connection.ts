// The connection file of a session: `.coordination-kit/wake/NAME.connection.json`, which `wake next`
// writes when the wake service first runs it for the session. It removes the file when Pi, the Pi Roam
// server or Vibe's relay leaves the session; that of a Claude session stays and shows that it stopped. The
// file names the process that holds the connection, so a reader can tell whether the session runs without
// contacting the service.
import { mkdirSync, rmSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";

import type { Layout } from "../../core/configuration/layout.ts";
import {
  JsonSyntaxError,
  lstatIfExists,
  readJsonIfExists,
  writeJsonDurable,
} from "../../core/files/durable.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import { isRecord } from "../../core/validate.ts";
import { type Frontend, type FrontendProcess, processIdentity } from "./process.ts";
import { connectionPath } from "./wakeFile.ts";

export interface Connection {
  readonly schema: 1;
  /** The service's ID of the subscription. */
  readonly id: string;
  readonly session: string;
  readonly address: string;
  /** The session's conversation when the file was written. */
  readonly conversation: string;
  /** The process that holds the connection: Claude's connector, Vibe's relay, Pi or the Pi Roam server. */
  readonly client: FrontendProcess;
}

function isProcess(value: unknown): value is FrontendProcess {
  return (
    isRecord(value) &&
    Number.isSafeInteger(value.pid) &&
    (value.pid as number) > 0 &&
    typeof value.startTime === "string" &&
    /^\d+$/u.test(value.startTime) &&
    typeof value.cwd === "string" &&
    isAbsolute(value.cwd)
  );
}

export function writeConnection(layout: Layout, connection: Connection): void {
  const path = connectionPath(layout, connection.session);
  mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  writeJsonDurable(path, connection);
}

/**
 * The recorded connection; "absent" only for confirmed absence, "invalid" for a file that holds no
 * connection and "unreadable" for one that cannot be read.
 */
export function readConnection(
  layout: Layout,
  session: string,
): Connection | "absent" | "invalid" | "unreadable" {
  const path = connectionPath(layout, session);
  let value: unknown;
  try {
    value = readJsonIfExists(path);
    if (value === undefined) {
      return lstatIfExists(path) === null ? "absent" : "unreadable";
    }
  } catch (error) {
    return error instanceof JsonSyntaxError ? "invalid" : "unreadable";
  }
  return isRecord(value) &&
    value.schema === 1 &&
    value.session === session &&
    typeof value.id === "string" &&
    typeof value.address === "string" &&
    isCanonicalUuid(value.conversation) &&
    isProcess(value.client)
    ? (value as unknown as Connection)
    : "invalid";
}

/** Remove the connection file of `session` if the subscription `id` wrote it. */
export function removeConnection(layout: Layout, session: string, id: string): void {
  const connection = readConnection(layout, session);
  if (typeof connection !== "string" && connection.id === id) {
    rmSync(connectionPath(layout, session), { force: true });
  }
}

const lives = ({ client }: Connection): boolean =>
  processIdentity(client.pid)?.startTime === client.startTime;

/**
 * Whether the process that holds the session's connection still runs; null when the file does not
 * say.
 */
export function connectionLive(layout: Layout, session: string): boolean | null {
  const connection = readConnection(layout, session);
  return connection === "absent"
    ? false
    : typeof connection === "string"
      ? null
      : lives(connection);
}

/**
 * The process that connects the session, while it runs and shows `conversation`, as `session list`
 * gives it; else null.
 */
export function liveFrontend(
  layout: Layout,
  session: string,
  conversation: string,
): Frontend | null {
  const connection = readConnection(layout, session);
  return typeof connection === "string" ||
    connection.conversation !== conversation ||
    !lives(connection)
    ? null
    : { conversation, ...connection.client };
}
