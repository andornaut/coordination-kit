import { expect, it } from "vitest";

import { parseRemote, remoteForge } from "./forgeRemote.ts";

it("names the forge and project from HTTPS, SSH and scp-style remote URLs", () => {
  expect(parseRemote("https://github.com/example/product.git")).toEqual({
    provider: "github",
    repository: "example/product",
  });
  expect(parseRemote("git@github.com:example/product.git")).toEqual({
    provider: "github",
    repository: "example/product",
  });
  expect(parseRemote("ssh://git@gitlab.com/group/sub/project.git")).toEqual({
    provider: "gitlab",
    repository: "group/sub/project",
  });
  expect(parseRemote("git@gitlab.example.invalid:group/project")).toEqual({
    hostname: "gitlab.example.invalid",
    provider: "gitlab",
    repository: "group/project",
  });
  expect(parseRemote("https://GitLab.Example.Invalid:8443/a/b/c")).toEqual({
    hostname: "gitlab.example.invalid:8443",
    provider: "gitlab",
    repository: "a/b/c",
  });
});

it("names no forge for local paths, other schemes and malformed project paths", () => {
  for (const url of [
    "/srv/git/product.git",
    "../product",
    "file:///srv/git/product.git",
    "https://github.com/example",
    "https://github.com/group/sub/project",
    "https://gitlab.example.invalid/group/../project",
    "https://gitlab.example.invalid/group/-project",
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
