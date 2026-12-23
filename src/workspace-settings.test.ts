import assert from "node:assert/strict";

import { test } from "vitest";

import type { SessionSettings } from "./types.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

// Resolved settings, as readWorkspaceSettings returns them for a root named "workspace".
const workspaceDefaults: SessionSettings & { stopTimeoutSeconds: number } = {
  tmuxSessionSuffix: "workspace",
  claude: { mode: "auto", remoteControl: false },
  codex: { mode: "auto" },
  mistral: { mode: "auto" },
  pi: { mode: "bypass" },
  "pi-roam": { mode: "bypass", server: "default" },
  stopTimeoutSeconds: 60,
};

test("reads schema 6 settings with defaults for every key but the schema", () => {
  const settings = (metadata: unknown) =>
    readWorkspaceSettings("/workspace", () => JSON.stringify(metadata));
  const notify = ["games-workspace"];
  assert.deepEqual(settings({ schema: 6, delivery: { managed: true, notify } }), {
    ...workspaceDefaults,
    deliveryManaged: true,
    deliveryNotify: notify,
  });
  const defaults = settings({ schema: 6 });
  assert.equal(defaults.stopTimeoutSeconds, 60);
  assert.equal(defaults.deliveryManaged, false);
  assert.deepEqual(defaults.deliveryNotify, []);
  assert.deepEqual(settings({ schema: 6, harnesses: {}, delivery: {} }), defaults);
  assert.deepEqual(
    settings({ schema: 6, harnesses: { claude: {}, codex: {} }, delivery: {} }),
    defaults,
  );
  assert.deepEqual(
    settings({
      schema: 6,
      tmuxSessionSuffix: "games",
      stopTimeoutSeconds: 0,
      harnesses: { claude: { mode: "bypass", remoteControl: true }, codex: { mode: "bypass" } },
    }),
    {
      tmuxSessionSuffix: "games",
      claude: { mode: "bypass", remoteControl: true },
      codex: { mode: "bypass" },
      mistral: { mode: "auto" },
      pi: { mode: "bypass" },
      "pi-roam": { mode: "bypass", server: "default" },
      stopTimeoutSeconds: 0,
      deliveryManaged: false,
      deliveryNotify: [],
    },
  );
});

test("rejects other schemas, unknown keys and invalid values", () => {
  const settings = (metadata: unknown) =>
    readWorkspaceSettings("/workspace", () => JSON.stringify(metadata));
  for (const other of [{}, { schema: 4 }, { schema: 5 }, { schema: 7 }]) {
    assert.throws(() => settings(other), /schema must be 6/);
  }
  assert.throws(
    () => readWorkspaceSettings("/workspace", () => "{"),
    /\/workspace\/workspace-kit\.json: invalid JSON: /,
  );
  for (const key of ["tmux", "claude", "codex", "namespace"]) {
    assert.throws(() => settings({ schema: 6, [key]: {} }), new RegExp(`unknown settings ${key}`));
  }
  assert.throws(
    () => settings({ schema: 6, tmuxSessionSuffix: "games", namespace: "games" }),
    /unknown settings namespace/,
  );
  assert.throws(
    () => settings({ schema: 6, delivery: { startup: "coordinator" } }),
    /only managed/,
  );
  assert.throws(() => settings({ schema: 6, delivery: null }), /delivery must contain/);
  assert.throws(
    () => settings({ schema: 6, delivery: { managed: "coordinator" } }),
    /delivery\.managed must be true or false/,
  );
  assert.throws(
    () => settings({ schema: 6, delivery: { notify: ["a", "a"] } }),
    /delivery\.notify must be a list of distinct addresses/,
  );
  for (const stopTimeoutSeconds of [-1, 1.5, 3601, "60", null]) {
    assert.throws(() => settings({ schema: 6, stopTimeoutSeconds }), /stopTimeoutSeconds must be/);
  }
  const harnesses = (value: unknown) => settings({ schema: 6, harnesses: value });
  for (const value of [null, { gemini: {} }]) {
    assert.throws(
      () => harnesses(value),
      /harnesses must contain only claude, codex, mistral and pi-roam$/,
    );
  }
  for (const claude of [null, { model: "opus" }]) {
    assert.throws(
      () => harnesses({ claude }),
      /harnesses\.claude must contain only mode and remoteControl$/,
    );
  }
  assert.throws(
    () => harnesses({ claude: { remoteControl: "yes" } }),
    /harnesses\.claude\.remoteControl must be true or false/,
  );
  for (const mistral of [null, { remoteControl: true }]) {
    assert.throws(() => harnesses({ mistral }), /harnesses\.mistral must contain only mode$/);
  }
  for (const codex of [null, { remoteControl: true }]) {
    assert.throws(() => harnesses({ codex }), /harnesses\.codex must contain only mode$/);
  }
  for (const harness of ["claude", "codex", "mistral"]) {
    for (const mode of ["full-auto", null]) {
      assert.throws(
        () => harnesses({ [harness]: { mode } }),
        new RegExp(`harnesses\\.${harness}\\.mode must be bypass or auto`),
      );
    }
  }
});

test("settings apply the tmux name rule to the tmux session suffix", () => {
  const settings = (root: string, tmuxSessionSuffix?: unknown) =>
    readWorkspaceSettings(root, () => JSON.stringify({ schema: 6, tmuxSessionSuffix }))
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
