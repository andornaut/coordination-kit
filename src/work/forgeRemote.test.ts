import { expect, it } from "vitest";

import { GitError, type GitRunner } from "../core/git.ts";
import { parseRemote, remoteForge, repositoryPath } from "./forgeRemote.ts";

it("names the GitHub repository from HTTPS, SSH and scp-style remote URLs", () => {
  for (const url of [
    "https://github.com/example/product.git",
    "https://www.github.com/example/product",
    "ssh://git@github.com:22/example/product.git",
    "git@github.com:example/product.git",
  ]) {
    expect(parseRemote(url), url).toEqual({ provider: "github", repository: "example/product" });
  }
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

it("gives each form of one repository the same path, on any host", () => {
  for (const url of [
    "https://forge.example.invalid/group/sub/product",
    "https://user@Forge.example.invalid:8443/group/sub/Product.git/",
    "ssh://git@forge.example.invalid:2222/group/sub/product.git",
    "git@forge.example.invalid:group/sub/product.git",
  ]) {
    expect(repositoryPath(url), url).toBe("forge.example.invalid/group/sub/product");
  }
  expect(repositoryPath("/srv/git/product.git")).toBeNull();
});

it("reads the configured remote URL and refuses a missing or unrecognized one", () => {
  const urls: Record<string, string> = { origin: "git@github.com:example/product.git" };
  const git = (_cwd: string, args: readonly string[]) => {
    const url = urls[args[2]!.split(".")[1]!];
    if (url === undefined) {
      throw new GitError("git-failed: fatal: missing", 1);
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

it("propagates remote URL lookup failures other than confirmed absence", () => {
  for (const failure of [
    new Error("missing"),
    new GitError("git-failed: fatal: bad config", 128),
  ]) {
    const git: GitRunner = () => {
      throw failure;
    };
    expect(() => remoteForge(git, "/checkout", "origin")).toThrow(failure);
  }
});
