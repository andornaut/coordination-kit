import { expect, it } from "vitest";

import { launchAgent, logLines, systemdUnit } from "./service.ts";

it("gives each line of the log its severity only in the journal", () => {
  expect(logLines(4, "run failed\nfor a reason\n", true)).toBe("<4>run failed\n<4>for a reason\n");
  expect(logLines(4, "run failed\n", false)).toBe("run failed\n");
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
