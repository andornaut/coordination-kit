import { chmodSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { hasSession, rootCli, workspaceRoot } from "../../../extensions/pi-roam/root.ts";
import { writeLink } from "../../core/configuration/workspaceLink.ts";
import { scratchDirectory, writeUserConfig } from "../../core/testFixtures.ts";
import { git } from "../../work/testLive.ts";

it("finds same and different real roots, with null only for confirmed absence", () => {
  const base = scratchDirectory("coordination-kit-pi-roam-root-");
  const [one, two, project] = ["one", "two", "project"].map((name) => join(base, name));
  for (const folder of [join(one!, "ada"), two!, join(project!, "src")]) {
    mkdirSync(folder, { recursive: true });
  }
  writeFileSync(join(one!, "coordination-kit.json"), "{}\n");
  writeFileSync(join(two!, "coordination-kit.json"), "{}\n");
  writeLink(project!, two!);
  expect(workspaceRoot(join(one!, "ada"))).toBe(one);
  expect(workspaceRoot(join(project!, "src"))).toBe(two);
  expect(workspaceRoot(join(one!, "ada"))).not.toBe(workspaceRoot(join(project!, "src")));
  expect(workspaceRoot(base)).toBeNull();
  // A missing configuration or linked directory is confirmed absence, not a failed lookup.
  rmSync(join(two!, "coordination-kit.json"));
  expect(workspaceRoot(project!)).toBeNull();
  rmSync(two!, { recursive: true });
  expect(workspaceRoot(project!)).toBeNull();
});

it("finds the root of the primary checkout from a linked worktree", () => {
  const base = scratchDirectory("coordination-kit-pi-roam-worktree-");
  const [root, project, elsewhere] = ["root", "project", "elsewhere"].map((name) =>
    join(base, name),
  );
  const own = join(root!, ".worktrees", "sk-0001");
  for (const checkout of [root!, project!]) {
    mkdirSync(checkout);
    writeFileSync(join(checkout, "coordination-kit.json"), "{}\n");
    git(checkout, "init", "-q");
    git(checkout, "add", ".");
    git(checkout, "commit", "-q", "-m", "Start");
  }
  git(root!, "worktree", "add", "-q", own);
  expect(workspaceRoot(own)).toBe(root);
  // The project belongs to ROOT now, and only its primary checkout has the link.
  rmSync(join(project!, "coordination-kit.json"));
  writeLink(project!, root!);
  git(project!, "worktree", "add", "-q", elsewhere!);
  expect(workspaceRoot(elsewhere!)).toBe(root);
});

it("propagates malformed workspace links", () => {
  const base = scratchDirectory("coordination-kit-pi-roam-malformed-");
  const project = join(base, "project");
  const link = join(project, ".coordination-kit", "workspace.json");
  mkdirSync(join(project, ".coordination-kit"), { recursive: true });
  writeFileSync(link, "{");
  expect(() => workspaceRoot(project)).toThrow(SyntaxError);
  writeFileSync(link, JSON.stringify({ root: 42 }));
  expect(() => workspaceRoot(project)).toThrow(/non-empty string/u);
});

it("propagates dangling workspace roots and links", () => {
  const base = scratchDirectory("coordination-kit-pi-roam-dangling-");
  const root = join(base, "root");
  const project = join(base, "project");
  const link = join(project, ".coordination-kit", "workspace.json");
  mkdirSync(root, { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(join(root, "coordination-kit.json"), "{}\n");
  writeLink(project, root);
  rmSync(root, { recursive: true });
  symlinkSync(join(base, "missing-root"), root);
  expect(() => workspaceRoot(project)).toThrow();
  rmSync(root);
  rmSync(link);
  symlinkSync(join(base, "missing-link"), link);
  expect(() => workspaceRoot(project)).toThrow();
});

it("propagates workspace permission failures", () => {
  if (process.getuid?.() === 0) {
    return;
  }
  const base = scratchDirectory("coordination-kit-pi-roam-permission-");
  const root = join(base, "root");
  const project = join(base, "project");
  const link = join(project, ".coordination-kit", "workspace.json");
  mkdirSync(root, { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(join(root, "coordination-kit.json"), "{}\n");
  writeLink(project, root);
  chmodSync(link, 0);
  try {
    expect(() => workspaceRoot(project)).toThrow();
  } finally {
    chmodSync(link, 0o600);
  }
});

it("trusts a root only when its own registry has a session of the server", () => {
  const base = scratchDirectory("coordination-kit-pi-roam-registry-");
  const [root, planted] = [join(base, "root"), join(base, "planted")];
  const session = "10000000-0000-4000-8000-000000000001";
  const other = "10000000-0000-4000-8000-000000000002";
  for (const folder of [root, planted]) {
    mkdirSync(join(folder, ".coordination-kit"), { recursive: true });
  }
  const file = join(root, ".coordination-kit", "registry.json");
  expect(hasSession(root, [session])).toBe(false);
  writeFileSync(file, JSON.stringify({ conversation: session }));
  expect(hasSession(root, [other, session])).toBe(true);
  expect(hasSession(root, [other])).toBe(false);
  expect(hasSession(root, [])).toBe(false);
  symlinkSync(file, join(planted, ".coordination-kit", "registry.json"));
  expect(hasSession(planted, [session])).toBe(false);
});

it("requires the CLI installed in the root", () => {
  const root = scratchDirectory("coordination-kit-pi-roam-cli-");
  expect(() => rootCli(root)).toThrow(/run npm ci --ignore-scripts there/u);
  const dist = join(root, "node_modules", "@andornaut", "coordination-kit", "dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "cli.js"), "");
  expect(rootCli(root)).toBe(join(dist, "cli.js"));
});

it("takes the command that npm installed for the user in a workspace that uses it", () => {
  const base = realpathSync(scratchDirectory("coordination-kit-pi-roam-command-"));
  const root = join(base, "root");
  const pinned = join(root, "node_modules", "@andornaut", "coordination-kit", "dist");
  const [dist, bin, npx] = ["lib/dist", "bin", "project/node_modules/.bin"].map((name) =>
    join(base, name),
  );
  for (const folder of [pinned, dist!, bin!, npx!]) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "cli.js"), "");
  }
  writeFileSync(join(root, "coordination-kit.json"), '{"kit":"path"}');
  vi.stubEnv("PATH", `${npx}:.:${bin}`);
  // npx puts the copy of a project on PATH.
  symlinkSync(join(pinned, "cli.js"), join(npx!, "coordination-kit"));
  // The first command found ends the search, so one of this machine plays no part.
  writeFileSync(join(bin!, "coordination-kit"), "");
  expect(() => rootCli(root)).toThrow(/npm install --global/u);
  rmSync(join(bin!, "coordination-kit"));
  symlinkSync(join(dist!, "cli.js"), join(bin!, "coordination-kit"));
  expect(rootCli(root)).toBe(join(bin!, "coordination-kit"));
  const metadata = join(base, "lib/package.json");
  writeFileSync(metadata, '{"version":"0.49.3"}');
  expect(() => rootCli(root)).toThrow(/too old for it: .*npm install --global/u);
  writeFileSync(metadata, '{"version":"0.50.0"}');
  expect(rootCli(root)).toBe(join(bin!, "coordination-kit"));

  // The folders of the user's configuration come first, as for the kit.
  const configured = join(base, "configured");
  mkdirSync(configured);
  symlinkSync(join(dist!, "cli.js"), join(configured, "coordination-kit"));
  const file = writeUserConfig({ searchPath: [configured] });
  expect(rootCli(root)).toBe(join(configured, "coordination-kit"));
  for (const unusable of ["{", '{"searchPath":["configured"]}']) {
    writeFileSync(file, unusable);
    expect(rootCli(root)).toBe(join(bin!, "coordination-kit"));
  }
});
