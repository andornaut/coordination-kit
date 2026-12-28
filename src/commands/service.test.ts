import { createServer } from "node:net";
import { join } from "node:path";

import { expect, it, onTestFinished, vi } from "vitest";

import { scratchDirectory } from "../core/testFixtures.ts";
import { startService } from "../service/server.ts";
import { runCli } from "../testCli.ts";
import { launchAgent, logLine, systemdUnit } from "./service.ts";

it("gives a line of the log its level, and its time only outside the journal", () => {
  const now = new Date("2026-12-28T07:00:00Z");
  expect(logLine("warning", "/w: failed\nfor a reason\n", true, now)).toBe(
    "<4>/w: failed\\nfor a reason\n",
  );
  const line = logLine("info", "stopped", false, now);
  expect(line).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:00[+-]\d\d:\d\d info stopped\n$/u);
  expect(new Date(line.split(" ")[0]!)).toEqual(now);
});

it("keeps each word of the command in the file for the system", () => {
  const command = ["/opt/a b/node", "/k&t/$x%.js", "service", "run"];
  expect(systemdUnit(command)).toContain(
    'ExecStart="/opt/a b/node" "/k&t/$$x%%.js" "service" "run"\n',
  );
  const agent = launchAgent(command, "/Users/ada");
  expect(agent).toContain("<string>/opt/a b/node</string>\n    <string>/k&amp;t/$x%.js</string>");
  expect(agent).toContain("<string>/Users/ada/Library/Logs/coordination-kit.log</string>");
});

/** A socket for the service of this test, and `service show` against it. */
function shownService() {
  const path = join(scratchDirectory("service-show-"), "s.sock");
  vi.stubEnv("COORDINATION_KIT_SERVICE_SOCKET", path);
  onTestFinished(() => void vi.unstubAllEnvs());
  return { path, show: () => runCli(scratchDirectory("nowhere-"), {}, ["service", "show"]) };
}

it("shows a service that is still starting", async () => {
  const { path, show } = shownService();
  const shown = show();
  await new Promise((done) => {
    setTimeout(done, 300);
  });
  const service = await startService({ log: () => undefined, path, version: "9.9.9" });
  onTestFinished(() => service.close());
  expect(await shown).toMatchObject({ code: 0, out: expect.stringContaining("9.9.9 runs since") });
});

it("exits 1 for a service that speaks no protocol of this kit", async () => {
  const { path, show } = shownService();
  const other = createServer((socket) => {
    socket.on("error", () => undefined);
    socket.end('{"protocols":[99],"service":"coordination-kit","version":"77.0.0"}\n');
  });
  await new Promise<void>((done) => {
    other.listen(path, done);
  });
  onTestFinished(() => void other.close());
  expect(await show()).toMatchObject({
    code: 1,
    out: expect.stringContaining("The wake service 77.0.0 speaks protocol 99, and this kit"),
  });
});
