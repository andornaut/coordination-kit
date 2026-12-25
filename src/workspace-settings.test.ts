import assert from "node:assert/strict";

import { test } from "vitest";

import type { SessionSettings } from "./types.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

// Resolved settings, as readWorkspaceSettings returns them for a root named "workspace".
const workspaceDefaults: SessionSettings & { stopTimeoutSeconds: number } = {
  tmuxSessionSuffix: "workspace",
  mode: "auto",
  claude: { remoteControl: false },
  "pi-roam": { server: "default" },
  stopTimeoutSeconds: 60,
};

test("reads schema 7 settings with defaults for every key but the schema", () => {
  const settings = (metadata: unknown) =>
    readWorkspaceSettings("/workspace", () => JSON.stringify(metadata));
  const notify = ["games-workspace"];
  assert.deepEqual(settings({ schema: 7, delivery: { managed: true, notify } }), {
    ...workspaceDefaults,
    deliveryManaged: true,
    deliveryNotify: notify,
  });
  const defaults = settings({ schema: 7 });
  assert.equal(defaults.stopTimeoutSeconds, 60);
  assert.equal(defaults.deliveryManaged, false);
  assert.deepEqual(defaults.deliveryNotify, []);
  assert.deepEqual(settings({ schema: 7, harnesses: {}, delivery: {} }), defaults);
  assert.deepEqual(
    settings({ schema: 7, harnesses: { claude: {}, "pi-roam": {} }, delivery: {} }),
    defaults,
  );
  assert.deepEqual(
    settings({
      schema: 7,
      tmuxSessionSuffix: "games",
      stopTimeoutSeconds: 0,
      mode: "bypass",
      harnesses: { claude: { remoteControl: true } },
    }),
    {
      tmuxSessionSuffix: "games",
      mode: "bypass",
      claude: { remoteControl: true },
      "pi-roam": { server: "default" },
      stopTimeoutSeconds: 0,
      deliveryManaged: false,
      deliveryNotify: [],
    },
  );
});

test("rejects other schemas, unknown keys and invalid values", () => {
  const settings = (metadata: unknown) =>
    readWorkspaceSettings("/workspace", () => JSON.stringify(metadata));
  for (const other of [{}, { schema: 4 }, { schema: 6 }, { schema: 8 }]) {
    assert.throws(
      () => settings(other),
      /schema must be 7, with one "mode" of bypass or auto at the top level, auto when omitted/,
    );
  }
  assert.throws(
    () => readWorkspaceSettings("/workspace", () => "{"),
    /\/workspace\/workspace-kit\.json: invalid JSON: /,
  );
  for (const key of ["tmux", "claude", "codex", "namespace"]) {
    assert.throws(() => settings({ schema: 7, [key]: {} }), new RegExp(`unknown settings ${key}`));
  }
  assert.throws(
    () => settings({ schema: 7, tmuxSessionSuffix: "games", namespace: "games" }),
    /unknown settings namespace/,
  );
  assert.throws(
    () => settings({ schema: 7, delivery: { startup: "coordinator" } }),
    /only managed/,
  );
  assert.throws(() => settings({ schema: 7, delivery: null }), /delivery must contain/);
  assert.throws(
    () => settings({ schema: 7, delivery: { managed: "coordinator" } }),
    /delivery\.managed must be true or false/,
  );
  assert.throws(
    () => settings({ schema: 7, delivery: { notify: ["a", "a"] } }),
    /delivery\.notify must be a list of distinct addresses/,
  );
  for (const stopTimeoutSeconds of [-1, 1.5, 3601, "60", null]) {
    assert.throws(() => settings({ schema: 7, stopTimeoutSeconds }), /stopTimeoutSeconds must be/);
  }
  const harnesses = (value: unknown) => settings({ schema: 7, harnesses: value });
  for (const value of [null, { gemini: {} }, { codex: { mode: "bypass" } }]) {
    assert.throws(() => harnesses(value), /harnesses must contain only claude and pi-roam$/);
  }
  for (const claude of [null, { mode: "bypass" }]) {
    assert.throws(
      () => harnesses({ claude }),
      /harnesses\.claude must contain only remoteControl$/,
    );
  }
  assert.throws(
    () => harnesses({ claude: { remoteControl: "yes" } }),
    /harnesses\.claude\.remoteControl must be true or false/,
  );
  for (const mode of ["full-auto", null]) {
    assert.throws(() => settings({ schema: 7, mode }), /: mode must be bypass or auto$/);
  }
});

test("settings apply the tmux name rule to the tmux session suffix", () => {
  const settings = (root: string, tmuxSessionSuffix?: unknown) =>
    readWorkspaceSettings(root, () => JSON.stringify({ schema: 7, tmuxSessionSuffix }))
      .tmuxSessionSuffix;
  for (const tmuxSessionSuffix of ["my.app", "games: ada", 4]) {
    assert.throws(
      () => settings("/workspace", tmuxSessionSuffix),
      /invalid tmuxSessionSuffix: use letters, digits, hyphens or underscores/,
    );
  }
  assert.equal(settings("/srv/my.app"), "my-app");
  assert.equal(settings("/srv/.app"), "workspace");
});
