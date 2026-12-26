import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import {
  CALLER_VARIABLES as PI_ROAM_CALLER_VARIABLES,
  canonicalFolder,
  canonicalWorkspaceRoot,
  hasSession,
  rootCli,
  shellPrefix,
  workspaceRoot,
} from "../../../extensions/pi-roam/root.ts";
import { CALLER_VARIABLES as CLI_CALLER_VARIABLES } from "../../adapters/shared/caller.ts";
import { writeLink } from "../../core/configuration/workspaceLink.ts";
import { scratchDirectory } from "../../core/testFixtures.ts";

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

it("accepts only an absolute, real Coordination Kit root", () => {
  const base = scratchDirectory("coordination-kit-pi-roam-canonical-");
  const root = join(base, "root");
  const plain = join(base, "plain");
  mkdirSync(root);
  mkdirSync(plain);
  writeFileSync(join(root, "coordination-kit.json"), "{}\n");
  expect(canonicalWorkspaceRoot(root)).toBe(root);
  expect(() => canonicalWorkspaceRoot("relative")).toThrow(/absolute/u);
  expect(() => canonicalWorkspaceRoot(plain)).toThrow(/not a Coordination Kit root/u);
  expect(() => canonicalWorkspaceRoot(join(base, "missing"))).toThrow();
  const alias = join(base, "alias");
  symlinkSync(root, alias);
  expect(() => canonicalWorkspaceRoot(alias)).toThrow(/realpathSync/u);
});

it("canonicalises an existing destination folder", () => {
  const base = scratchDirectory("coordination-kit-pi-roam-folder-");
  const existing = join(base, "existing");
  mkdirSync(existing);
  expect(canonicalFolder(existing)).toBe(realpathSync(existing));
});

it("refuses missing final and nested destination folders", () => {
  const base = scratchDirectory("coordination-kit-pi-roam-folder-missing-");
  expect(() => canonicalFolder(join(base, "missing"))).toThrow(/ENOENT/u);
  expect(() => canonicalFolder(join(base, "missing-parent", "child"))).toThrow(/ENOENT/u);
});

it("refuses malformed and non-directory destinations", () => {
  const base = scratchDirectory("coordination-kit-pi-roam-folder-invalid-");
  const file = join(base, "file");
  writeFileSync(file, "");
  expect(() => canonicalFolder(file)).toThrow(/not a directory/u);
  expect(() => canonicalFolder("relative")).toThrow(/absolute/u);
  expect(() => canonicalFolder("")).toThrow(/absolute/u);
  expect(() => canonicalFolder(join(base, "bad\0path"))).toThrow(/NUL/u);
});

it("provides target-root data for symlink alias refusal", () => {
  const base = scratchDirectory("coordination-kit-pi-roam-folder-alias-");
  const rootA = join(base, "a");
  const rootB = join(base, "b");
  const destination = join(rootB, "destination");
  mkdirSync(rootA, { recursive: true });
  mkdirSync(destination, { recursive: true });
  writeFileSync(join(rootA, "coordination-kit.json"), "{}\n");
  writeFileSync(join(rootB, "coordination-kit.json"), "{}\n");
  const alias = join(rootA, "alias");
  symlinkSync(destination, alias);

  const existing = canonicalFolder(alias);
  expect(existing).toBe(realpathSync(destination));
  expect(workspaceRoot(existing)).toBe(realpathSync(rootB));
  expect(workspaceRoot(existing)).not.toBe(realpathSync(rootA));
  expect(() => canonicalFolder(join(alias, "new-child"))).toThrow(/ENOENT/u);
  expect(() => canonicalWorkspaceRoot(alias)).toThrow(/realpathSync/u);
});

it("propagates dangling destination links and permission failures", () => {
  const base = scratchDirectory("coordination-kit-pi-roam-folder-errors-");
  const alias = join(base, "alias");
  symlinkSync(join(base, "missing-target"), alias);
  expect(() => canonicalFolder(alias)).toThrow();
  expect(() => canonicalFolder(join(alias, "child"))).toThrow();
  if (process.getuid?.() === 0) {
    return;
  }
  const parent = join(base, "parent");
  mkdirSync(parent);
  chmodSync(parent, 0);
  try {
    expect(() => canonicalFolder(join(parent, "child"))).toThrow();
  } finally {
    chmodSync(parent, 0o700);
  }
});

it("keeps packaged caller variables identical to the CLI set", () => {
  expect(PI_ROAM_CALLER_VARIABLES).toEqual(CLI_CALLER_VARIABLES);
});

it("unsets the ambient root and quotes confirmed shell values literally", () => {
  const root = "/tmp/root with ' quote $HOME\nnext";
  const session = "session ' \" $HOME `printf no` $(printf no)\nnext";
  const prefix = shellPrefix(root, session);
  expect(prefix.startsWith("unset COORDINATION_KIT_ROOT\nunset CLAUDE_CODE_SESSION_ID\n")).toBe(
    true,
  );
  expect(prefix).toContain("\nexport COORDINATION_KIT_ROOT=");
  const output = execFileSync(
    "/bin/sh",
    ["-c", `${prefix}printf '%s\\036%s' "$PI_ROAM_SESSION_ID" "$COORDINATION_KIT_ROOT"`],
    {
      encoding: "utf8",
      env: {
        COORDINATION_KIT_ROOT: "/ambient",
        PI_ROAM_SESSION_ID: "ambient",
      },
    },
  );
  expect(output).toBe(`${session}\u001e${root}`);
  expect(() => shellPrefix("bad\0root", "session")).toThrow(/NUL/u);
  expect(() => shellPrefix("/root", "bad\0session")).toThrow(/NUL/u);
});

it("removes every caller variable through the shell", () => {
  const root = "/tmp/confirmed root";
  const session = "confirmed-session";
  const names = [...CLI_CALLER_VARIABLES, "COORDINATION_KIT_ROOT"];
  const env = Object.fromEntries(names.map((name) => [name, `ambient-${name}`]));
  const report = names.map((name) => `printf '%s\\036%s\\036' '${name}' "\${${name}-}"`).join("\n");
  const output = execFileSync("/bin/sh", ["-c", `${shellPrefix(root, session)}${report}`], {
    encoding: "utf8",
    env,
  });
  const fields = output.split("\u001e");
  const seen = Object.fromEntries(
    names.map((name, index) => [fields[index * 2]!, fields[index * 2 + 1]!]),
  );
  const confirmed: Readonly<Record<string, string>> = {
    COORDINATION_KIT_ROOT: root,
    PI_ROAM_SESSION_ID: session,
  };
  const expected = Object.fromEntries(names.map((name) => [name, confirmed[name] ?? ""]));
  expect(seen).toEqual(expected);
});

it("relays with the CLI installed in the root, else with the plugin's own", () => {
  const root = scratchDirectory("coordination-kit-pi-roam-cli-");
  expect(rootCli(root, "/kit")).toBe("/kit/dist/cli.js");
  const dist = join(root, "node_modules", "@andornaut", "coordination-kit", "dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "cli.js"), "");
  expect(rootCli(root, "/kit")).toBe(join(dist, "cli.js"));
});
