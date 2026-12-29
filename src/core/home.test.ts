import { homedir } from "node:os";

import { afterEach, expect, it, vi } from "vitest";

import { readUserConfig } from "./configuration/userConfig.ts";
import { homeFolder } from "./home.ts";

vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  homedir: vi.fn<typeof homedir>(),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

it("takes the root folder for an account without a home folder, whose configuration sets nothing", () => {
  vi.mocked(homedir).mockReturnValue("/home/ada");
  expect(homeFolder()).toBe("/home/ada");
  vi.mocked(homedir).mockReturnValue("");
  expect(homeFolder()).toBe("/");
  vi.mocked(homedir).mockImplementation(() => {
    throw new Error("uv_os_homedir returned ENOENT");
  });
  expect(homeFolder()).toBe("/");
  vi.stubEnv("XDG_CONFIG_HOME", undefined);
  expect(readUserConfig()).toMatchObject({ launch: {}, trustedParents: [] });
});
