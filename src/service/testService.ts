// A wake service for the tests of the processes that connect a session to it.
import { createServer, type Socket } from "node:net";
import { join } from "node:path";

import { onTestFinished } from "vitest";

import { readLines } from "../../extensions/pi-roam/service.ts";

/** A service at a socket in DIRECTORY, which the end of the test closes. */
export async function testService(directory: string) {
  const path = join(directory, "s.sock");
  const sockets = new Set<Socket>();
  const subscribed: string[][] = [];
  const service = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => sockets.delete(socket));
    readLines(socket, ({ subscribe }) =>
      subscribed.push((subscribe as { command: string[] }).command),
    );
    socket.write('{"protocols":[1],"service":"coordination-kit","version":"0.0.0"}\n');
  });
  await new Promise<void>((done) => {
    service.listen(path, done);
  });
  onTestFinished(() => void service.close());
  return {
    connections: () => sockets.size,
    /** End every connection, as a restart of the service does. */
    drop: () => sockets.forEach((socket) => socket.destroy()),
    notify: (text: string, seq = 1) =>
      sockets.forEach((socket) => socket.write(`${JSON.stringify({ seq, text })}\n`)),
    path,
    /** The command of each subscription. */
    subscribed,
  };
}
