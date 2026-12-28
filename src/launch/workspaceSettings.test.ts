import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { test } from "vitest";

import { validateConfig } from "../core/configuration/config.ts";
import { writeSettings } from "./testing/settings.ts";
import { emptyRoot } from "./testing/workspace.ts";
import { readWorkspaceSettings, workspaceSettings } from "./workspaceSettings.ts";

const project = { projects: { ada: { path: "." } }, schema: 4 };

test("the settings of a root are those of its launch key", (t) => {
  const root = emptyRoot(t);
  writeSettings(root, {
    delivery: { notify: ["ada"] },
    harnesses: { claude: { remoteControl: true } },
    tmuxSessionSuffix: "games",
  });
  assert.deepEqual(readWorkspaceSettings(root), {
    claude: { remoteControl: true },
    codex: {},
    deliveryManaged: false,
    deliveryNotify: ["ada"],
    mode: "auto",
    sources: { mode: null, remoteControl: "coordination-kit.json" },
    pi: {},
    "pi-roam": { server: "default" },
    tmuxSessionSuffix: "games",
    autoUpdate: true,
    trustedParents: [],
    vibe: {},
  });
});

test("a root without the launch key has the default of every setting", (t) => {
  const root = emptyRoot(t);
  assert.throws(() => readWorkspaceSettings(root), { name: "ConfigMissing" });
  writeSettings(root);
  const defaults = readWorkspaceSettings(root);
  writeFileSync(join(root, "coordination-kit.json"), JSON.stringify(project));
  assert.deepEqual(readWorkspaceSettings(root), defaults);
});

test("only a workspace of several projects has a tmux session suffix by default", () => {
  const several = { ada: { path: "." }, bob: { path: "bob" } };
  const suffix = (root: string, projects: object = several, launch: object = {}) =>
    workspaceSettings(root, validateConfig({ launch, projects, schema: 4 })).tmuxSessionSuffix;
  assert.equal(suffix("/srv/games", project.projects), null);
  assert.equal(suffix("/srv/games", project.projects, { tmuxSessionSuffix: "set" }), "set");
  // The name of the root as tmux accepts it.
  assert.equal(suffix("/srv/my.project"), "my-project");
  assert.equal(suffix("/srv/.project"), "workspace");
});
