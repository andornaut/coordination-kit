import assert from "node:assert/strict";
import { test } from "node:test";
import { migrateSessionMarkers } from "../scripts/migrate-session-markers.mjs";
import { marker } from "../scripts/session-plan.mjs";

const root = "/fixture";
const id = "01234567-89ab-4def-8123-456789abcdef";
const native = { pid: 12, harness: "codex", id, cwd: root };
const layout = { root, config: { apps: {} } };
const registry = {
  revision: 7,
  host: { root: "." },
  harness: "codex",
  roles: {
    coordinator: {
      worktree: ".",
      conversations: { codex: id },
    },
  },
};
const handoff = " original \\ ; #{}\n";
const oldOptions = {
  "@game-session-role": "coordinator",
  "@game-session-harness": "codex",
  "@game-session-marker": marker(5, "coordinator", "codex", id),
  "@game-handoff-marker": handoff,
  "@agent-thread-id": id,
  "@independent-option": "keep",
};
const newOptions = {
  "@session-role": "coordinator",
  "@session-harness": "codex",
  "@session-marker": oldOptions["@game-session-marker"],
  "@session-handoff-marker": handoff,
  "@agent-thread-id": id,
  "@independent-option": "keep",
};

function fixture() {
  const rows = [
    {
      pane: "%1",
      session: "codex-fixture",
      name: "workspace",
      id,
      frontends: [native],
    },
    {
      pane: "%218",
      session: "codex-fixture",
      name: "independent",
      frontends: [],
    },
  ];
  const inventory = [native];
  const options = {
    "%1": { ...oldOptions },
    "%218": { "@independent-option": "keep" },
  };
  const changes = [];
  const tmux = ([command, mode, target, pane, key, format]) => {
    assert.equal(target, "-t");
    if (command === "show-options") {
      assert.equal(mode, "-pqv");
      return Object.hasOwn(options[pane], key) ? `${options[pane][key]}\n` : "";
    }
    assert.equal(command, "set-option");
    if (mode === "-pFo") {
      assert.equal(Object.hasOwn(options[pane], key), false);
      if (format.startsWith("#{")) {
        assert.match(format, /^#\{@game-(?:session|handoff)-[a-z]+\}$/);
        options[pane][key] = options[pane][format.slice(2, -1)];
      } else {
        assert.match(format, /^(?:workspace|sessions-r\d+-[a-f0-9]{20})$/);
        options[pane][key] = format;
      }
    } else {
      assert.equal(mode, "-pu");
      delete options[pane][key];
    }
    changes.push([pane, key, mode]);
    return "";
  };
  const ports = {
    tmux,
    panes: () => rows,
    processes: () => inventory,
    settings: {
      namespace: "fixture",
      windows: { coordinator: "workspace", workspace: "workspace" },
    },
  };
  return { rows, inventory, options, changes, ports };
}

test("preview leaves panes untouched; apply verifies copies and keeps the native ID and independent options", async () => {
  const { ports, options, changes } = fixture();
  const preview = await migrateSessionMarkers(layout, registry, ports);
  assert.deepEqual(preview, {
    applied: false,
    panes: [
      { pane: "%1", role: "coordinator", status: "planned" },
      { pane: "%218", status: "skipped" },
    ],
  });
  assert.deepEqual(changes, []);
  const result = await migrateSessionMarkers(layout, registry, {
    ...ports,
    apply: true,
  });
  assert.deepEqual(
    result.panes.map(({ status }) => status),
    ["migrated", "skipped"],
  );
  assert.deepEqual(options["%1"], newOptions);
  assert.deepEqual(options["%218"], { "@independent-option": "keep" });
  assert.deepEqual(
    changes.map(([, , mode]) => mode),
    ["-pFo", "-pFo", "-pFo", "-pFo", "-pu", "-pu", "-pu", "-pu"],
  );
  const retry = await migrateSessionMarkers(layout, registry, {
    ...ports,
    apply: true,
  });
  assert.deepEqual(
    retry.panes.map(({ status }) => status),
    ["skipped", "skipped"],
  );
  assert.equal(changes.length, 8);
});

test("a dead pane needs its exact deterministic marker, including the original registry revision", async () => {
  const { ports, rows, inventory, options } = fixture();
  rows[0].dead = true;
  rows[0].frontends = [];
  inventory.length = 0;
  const exact = await migrateSessionMarkers(layout, registry, ports);
  assert.equal(exact.panes[0].status, "planned");
  options["%1"]["@game-session-marker"] = marker(8, "coordinator", "codex", id);
  const future = await migrateSessionMarkers(layout, registry, ports);
  assert.equal(future.panes[0].status, "blocked");
  assert.match(future.panes[0].reason, /session marker/);
});

test("a dormant pane on the non-effective harness migrates without changing ownership", async () => {
  for (const claudeId of [id, "22345678-89ab-4def-8123-456789abcdef"]) {
    const { ports, rows, options } = fixture();
    const current = structuredClone(registry);
    current.roles.coordinator.conversations.claude = claudeId;
    const dormantMarker = marker(5, "coordinator", "claude", claudeId);
    rows.push({
      pane: "%3",
      session: "claude-fixture",
      name: "workspace",
      id: claudeId,
      dead: true,
      frontends: [],
    });
    options["%3"] = {
      ...oldOptions,
      "@game-session-harness": "claude",
      "@game-session-marker": dormantMarker,
      "@agent-thread-id": claudeId,
    };
    const before = structuredClone(current);
    const result = await migrateSessionMarkers(layout, current, {
      ...ports,
      apply: true,
    });
    assert.deepEqual(
      result.panes.map(({ status }) => status),
      ["migrated", "skipped", "migrated"],
    );
    assert.deepEqual(options["%3"], {
      ...newOptions,
      "@session-harness": "claude",
      "@session-marker": dormantMarker,
      "@agent-thread-id": claudeId,
    });
    assert.deepEqual(current, before);
  }
});

test("duplicate, conflicting and wrong-root evidence blocks writes", async () => {
  for (const tamper of [
    ({ options }) => (options["%1"]["@session-role"] = "other"),
    ({ inventory }) => inventory.push({ ...native, pid: 13 }),
    ({ rows, inventory }) => {
      const wrong = { ...native, cwd: "/other" };
      rows[0].frontends = [wrong];
      inventory[0] = wrong;
    },
    ({ rows }) => rows.push({ ...rows[0], pane: "%218" }),
  ]) {
    const current = fixture();
    tamper(current);
    const result = await migrateSessionMarkers(layout, registry, {
      ...current.ports,
      apply: true,
    });
    assert.equal(result.panes[0].status, "blocked");
    assert.deepEqual(current.changes, []);
  }
});

test("unrelated namespaces are skipped, while blocked owned panes prevent apply", async () => {
  const { ports, options, rows, changes } = fixture();
  const foreign = "22345678-89ab-4def-8123-456789abcdef";
  options["%218"] = {
    ...oldOptions,
    "@game-session-role": "another-operator",
    "@agent-thread-id": foreign,
  };
  rows[1] = { ...rows[1], id: foreign, session: "codex-foreign" };
  const preview = await migrateSessionMarkers(layout, registry, ports);
  assert.deepEqual(
    preview.panes.map(({ status }) => status),
    ["planned", "skipped"],
  );
  rows[1].session = "codex-fixture";
  const refused = await migrateSessionMarkers(layout, registry, {
    ...ports,
    apply: true,
  });
  assert.equal(refused.applied, false);
  assert.deepEqual(
    refused.panes.map(({ status }) => status),
    ["planned", "blocked"],
  );
  assert.deepEqual(changes, []);
});

test("interrupted cleanup can retry once the exact old and new values agree", async () => {
  const { ports, options, changes } = fixture();
  const interrupted = await migrateSessionMarkers(layout, registry, {
    ...ports,
    apply: true,
    tmux(args) {
      if (args[1] === "-pu" && args[4] === "@game-session-harness")
        throw new Error("interrupted");
      return ports.tmux(args);
    },
  });
  assert.equal(interrupted.panes[0].status, "blocked");
  assert.equal(options["%1"]["@session-handoff-marker"], handoff);
  assert.equal(options["%1"]["@game-handoff-marker"], handoff);
  assert.equal(Object.hasOwn(options["%1"], "@game-session-role"), false);
  const retry = await migrateSessionMarkers(layout, registry, {
    ...ports,
    apply: true,
  });
  assert.equal(retry.panes[0].status, "migrated");
  assert.deepEqual(options["%1"], newOptions);
  assert.equal(changes.length, 8);
});

test("explicit role rename on the current registry verifies the previous marker and can resume cleanup", async () => {
  const { ports, options } = fixture();
  const current = {
    ...registry,
    roles: {
      workspace: {
        worktree: ".",
        conversations: { codex: id },
      },
    },
  };
  const plain = await migrateSessionMarkers(layout, current, ports);
  assert.equal(plain.panes[0].status, "blocked");
  const roleRenames = { coordinator: "workspace" };
  options["%1"]["@game-session-marker"] = marker(5, "different", "codex", id);
  const stale = await migrateSessionMarkers(layout, current, {
    ...ports,
    roleRenames,
  });
  assert.match(stale.panes[0].reason, /does not attest/);
  options["%1"]["@game-session-marker"] = oldOptions["@game-session-marker"];
  const interrupted = await migrateSessionMarkers(layout, current, {
    ...ports,
    roleRenames,
    apply: true,
    tmux(args) {
      if (args[1] === "-pu" && args[4] === "@game-session-harness")
        throw new Error("interrupted");
      return ports.tmux(args);
    },
  });
  assert.equal(interrupted.panes[0].status, "blocked");
  assert.equal(Object.hasOwn(options["%1"], "@game-session-role"), false);
  const resumed = await migrateSessionMarkers(layout, current, {
    ...ports,
    roleRenames,
    apply: true,
  });
  assert.equal(resumed.panes[0].status, "migrated");
  assert.deepEqual(options["%1"], {
    ...newOptions,
    "@session-role": "workspace",
    "@session-marker": marker(current.revision, "workspace", "codex", id),
  });
  await assert.rejects(
    migrateSessionMarkers(layout, registry, { ...ports, roleRenames }),
    /Role renames must map absent stored roles/,
  );
});

test("changed frontend evidence after copying keeps every old option", async () => {
  const { ports, options, changes, rows, inventory } = fixture();
  const result = await migrateSessionMarkers(layout, registry, {
    ...ports,
    apply: true,
    tmux(args) {
      const response = ports.tmux(args);
      if (args[1] === "-pFo" && args[4] === "@session-handoff-marker") {
        const replacement = { ...native, pid: 13 };
        rows[0].frontends = [replacement];
        inventory[0] = replacement;
      }
      return response;
    },
  });
  assert.equal(result.panes[0].status, "blocked");
  for (const [key, value] of Object.entries(oldOptions))
    assert.equal(options["%1"][key], value);
  assert.equal(changes.length, 4);
});
