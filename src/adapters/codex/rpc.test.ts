import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";

import { expect, it, onTestFinished } from "vitest";

import { connectControl } from "./rpc.ts";

it("connects to the target of a link whose own path is too long for a socket", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "ck-rpc-"));
  onTestFinished(() => rmSync(scratch, { recursive: true }));
  const path = join(scratch, "control.sock");
  const link = join(scratch, "x".repeat(120), "control.sock");
  mkdirSync(dirname(link));
  symlinkSync(path, link);
  let request = "";
  const server = createServer((socket) => {
    socket.once("data", (bytes) => {
      request = bytes.toString("latin1");
      socket.destroy();
    });
  });
  await new Promise<void>((done) => {
    server.listen(path, done);
  });
  onTestFinished(() => void server.close());
  await expect(connectControl(performance.now() + 5000, link)).rejects.toThrow(
    "native connection closed",
  );
  expect(request).toMatch(/^GET \/ HTTP\/1\.1\r\n/u);
});
