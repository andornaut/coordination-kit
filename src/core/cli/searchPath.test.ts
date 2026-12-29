import { dirname } from "node:path";

import { expect, it } from "vitest";

import { searchPath } from "./searchPath.ts";

it("adds the user's folder of commands after those of PATH, once", () => {
  const short = searchPath({ HOME: "/home/ada", PATH: "/usr/bin:/bin" }).split(":");
  expect(short.slice(0, 3)).toEqual(["/usr/bin", "/bin", "/home/ada/.local/bin"]);
  expect(short).toContain(dirname(process.execPath));
  const full = short.join(":");
  expect(searchPath({ HOME: "/home/ada", PATH: full })).toBe(full);
});

it("adds no relative folder without a home folder or a PATH", () => {
  expect(searchPath({}).split(":")).not.toContain("");
  expect(searchPath({ HOME: "ada" })).not.toContain("ada");
});
