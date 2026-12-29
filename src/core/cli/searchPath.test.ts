import { dirname } from "node:path";

import { expect, it, vi } from "vitest";

import { scratchDirectory, writeUserConfig } from "../testFixtures.ts";
import { searchPath } from "./searchPath.ts";

/** An own folder for the user configuration, which this returns the writer of. */
function configuration() {
  vi.stubEnv("XDG_CONFIG_HOME", scratchDirectory("search-path-"));
  return writeUserConfig;
}

it("adds the user's folder of commands after those of PATH, once", () => {
  configuration();
  vi.stubEnv("HOME", "/home/ada");
  const short = searchPath("/usr/bin:/bin").split(":");
  expect(short.slice(0, 3)).toEqual(["/usr/bin", "/bin", "/home/ada/.local/bin"]);
  expect(short).toContain(dirname(process.execPath));
  expect(searchPath(short.join(":"))).toBe(short.join(":"));
  expect(searchPath().split(":")).not.toContain("");
});

it("puts the configured folders first, and passes over an invalid configuration", () => {
  const configure = configuration();
  configure({ searchPath: ["/opt/agents/bin"] });
  const found = searchPath("/usr/bin:/opt/agents/bin:/bin");
  expect(found.split(":").slice(0, 3)).toEqual(["/opt/agents/bin", "/usr/bin", "/bin"]);
  expect(searchPath(found)).toBe(found);
  configure({ searchPath: ["bin"] });
  expect(searchPath("/usr/bin")).toMatch(/^\/usr\/bin:/u);
});
