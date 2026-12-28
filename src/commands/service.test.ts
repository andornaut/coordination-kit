import { expect, it } from "vitest";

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
