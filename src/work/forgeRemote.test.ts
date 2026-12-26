import { expect, it } from "vitest";

import { parseRemote, remoteForge } from "./forgeRemote.ts";

it("names the GitHub repository from HTTPS, SSH and scp-style remote URLs", () => {
  expect(parseRemote("https://github.com/example/product.git")).toEqual({
    provider: "github",
    repository: "example/product",
  });
  expect(parseRemote("git@github.com:example/product.git")).toEqual({
    provider: "github",
    repository: "example/product",
  });
});

it("names no forge for local paths, other schemes, other hosts and malformed project paths", () => {
  for (const url of [
    "/srv/git/product.git",
    "../product",
    "file:///srv/git/product.git",
    "https://github.com/example",
    "https://github.com/group/sub/project",
    "https://github.com/group/-project",
    "https://gitlab.com/group/project",
    "git@forge.example.invalid:group/project",
  ]) {
    expect(parseRemote(url)).toBeNull();
  }
});

it("reads the configured remote URL and refuses a missing or unrecognized one", () => {
  const urls: Record<string, string> = { origin: "git@github.com:example/product.git" };
  const git = (_cwd: string, args: readonly string[]) => {
    const url = urls[args[2]!.split(".")[1]!];
    if (url === undefined) {
      throw new Error("missing");
    }
    return `${url}\n`;
  };
  expect(remoteForge(git, "/checkout", "origin")).toEqual({
    provider: "github",
    repository: "example/product",
  });
  expect(() => remoteForge(git, "/checkout", "upstream")).toThrow("project-forge-unconfigured");
  urls.upstream = "/srv/git/product.git";
  expect(() => remoteForge(git, "/checkout", "upstream")).toThrow("project-forge-unconfigured");
});
