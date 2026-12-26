import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { test } from "vitest";

import { validateConfig } from "../core/configuration/config.ts";
import { writeSettings } from "./testing/settings.ts";
import { emptyRoot } from "./testing/workspace.ts";
import { readWorkspaceSettings, workspaceSettings } from "./workspaceSettings.ts";

const app = { apps: { ada: { path: "." } }, schema: 3 };

test("the settings of a root are those of its launch key", (t) => {
  const root = emptyRoot(t);
  writeSettings(root, {
    delivery: { notify: ["ada"] },
    harnesses: { claude: { remoteControl: true } },
    tmuxSessionSuffix: "games",
  });
  assert.deepEqual(readWorkspaceSettings(root), {
    claude: { remoteControl: true },
    deliveryManaged: false,
    deliveryNotify: ["ada"],
    mode: "auto",
    "pi-roam": { server: "default" },
    stopTimeoutSeconds: 60,
    tmuxSessionSuffix: "games",
  });
});

test("a root without the launch key has the default of every setting", (t) => {
  const root = emptyRoot(t);
  assert.throws(() => readWorkspaceSettings(root), { name: "ConfigMissing" });
  writeSettings(root);
  const defaults = readWorkspaceSettings(root);
  writeFileSync(join(root, "coordination-kit.json"), JSON.stringify(app));
  assert.deepEqual(readWorkspaceSettings(root), defaults);
});

test("the tmux session suffix defaults to the root's name as tmux accepts it", () => {
  const { launch } = validateConfig(app);
  const suffix = (root: string) => workspaceSettings(root, launch).tmuxSessionSuffix;
  assert.equal(suffix("/srv/my.app"), "my-app");
  assert.equal(suffix("/srv/.app"), "workspace");
});
