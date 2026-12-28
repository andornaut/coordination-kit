import { expect, it } from "vitest";

import { parseLsof, parsePs } from "./macProcess.ts";

it("reads the processes that ps prints", () => {
  const text = [
    "    1     0 Ss   Mon Dec 28 05:34:34 2026     launchd          /sbin/launchd",
    "  812   790 S+   Fri Jan  1 00:00:00 2027     2.1.358          claude --resume ID --name ada (claude)",
    "  813   790 Z+   Fri Jan  1 00:00:01 2027     node             ",
    "",
  ].join("\n");
  expect(parsePs(text)).toEqual([
    {
      argv: ["/sbin/launchd"],
      executable: "launchd",
      exited: false,
      parent: 0,
      pid: 1,
      startTime: "1798436074",
    },
    {
      argv: ["claude", "--resume", "ID", "--name", "ada", "(claude)"],
      executable: "2.1.358",
      exited: false,
      parent: 790,
      pid: 812,
      startTime: "1798761600",
    },
    {
      argv: [],
      executable: "node",
      exited: true,
      parent: 790,
      pid: 813,
      startTime: "1798761601",
    },
  ]);
});

it("reads the working directories that lsof prints, without those that it could not read", () => {
  const text = "p812\nfcwd\nn/Users/ada/my project\np813\nfcwd\nncwd (Permission denied)\n";
  expect(parseLsof(text)).toEqual(new Map([[812, "/Users/ada/my project"]]));
});
