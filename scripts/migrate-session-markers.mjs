import { execFileSync } from "node:child_process";
import {
  inspectPanes,
  processes as readProcesses,
} from "./session-observation.mjs";
import { marker, plan, sessionNamespace } from "./session-plan.mjs";
import { readWorkspaceSettings } from "./workspace-settings.mjs";

const pairs = [
  ["@game-session-role", "@session-role"],
  ["@game-session-harness", "@session-harness"],
  ["@game-session-marker", "@session-marker"],
  ["@game-handoff-marker", "@session-handoff-marker"],
];

// Option values are opaque. In particular, a handoff marker need not be a token.
function tmuxCommand(args) {
  return execFileSync("tmux", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function option(tmux, pane, key) {
  const value = tmux(["show-options", "-pqv", "-t", pane, key]);
  return value === "" ? null : value.replace(/\n$/, "");
}

function recordedMarker(value, registry, role, harness, id) {
  if (typeof value !== "string") return false;
  const revision = Number(/^sessions-r(\d+)-[a-f0-9]{20}$/.exec(value)?.[1]);
  return (
    Number.isSafeInteger(revision) &&
    revision <= registry.revision &&
    value === marker(revision, role, harness, id)
  );
}

function optionTarget(registry, renames, options, id) {
  const [oldRole, newRole] = options[0];
  const values = options.map(([previous, current]) => current ?? previous);
  const harness = values[1];
  const oldMarker = options[2][0];
  const reopenedRename = Object.keys(renames).find(
    (from) =>
      oldRole === null &&
      renames[from] === newRole &&
      recordedMarker(oldMarker, registry, from, harness, id),
  );
  const previous =
    oldRole !== null && Object.hasOwn(renames, oldRole)
      ? oldRole
      : reopenedRename;
  if (previous !== undefined) {
    values[0] = renames[previous];
    values[2] = marker(registry.revision, values[0], harness, id);
    if (!recordedMarker(oldMarker, registry, previous, harness, id))
      return {
        values,
        conflict: "Old deterministic marker does not attest the renamed role",
      };
  }
  const conflict = options.some(
    ([old, current], index) =>
      current !== null &&
      (old !== null || (previous !== undefined && index === 0)) &&
      current !==
        (previous !== undefined && (index === 0 || index === 2)
          ? values[index]
          : old),
  );
  return {
    values,
    ...(conflict ? { conflict: "Old and new pane options disagree" } : {}),
  };
}

function observations(
  layout,
  registry,
  settings,
  tmux,
  processes,
  panes,
  renames,
) {
  const all = processes();
  const inventory = panes(all, tmux).map((entry) => {
    if (!/^%\d+$/.test(entry.pane))
      throw new Error("Invalid pane in session marker inventory");
    const options = pairs.map((keys) =>
      keys.map((key) => option(tmux, entry.pane, key)),
    );
    const { values, conflict } = optionTarget(
      registry,
      renames,
      options,
      entry.id,
    );
    const [role, harness] = values;
    return { ...entry, role, harness, options, values, conflict };
  });
  const slots = ["claude", "codex"].flatMap((harness) => {
    const roles = Object.keys(registry.roles).filter(
      (role) => registry.roles[role].conversations[harness],
    );
    if (!roles.length) return [];
    const candidates = inventory.map((entry) => {
      const other = entry.harness;
      // An exact marker on the other harness does not claim this harness's ID.
      // Keep ambiguous panes and all observed frontends in the ownership check.
      if (
        other !== harness &&
        !entry.conflict &&
        entry.id &&
        registry.roles[entry.role]?.conversations?.[other] === entry.id &&
        recordedMarker(
          entry.values[2],
          registry,
          entry.role,
          other,
          entry.id,
        ) &&
        entry.frontends.every((frontend) => frontend.harness === other)
      )
        return { ...entry, id: null };
      return entry;
    });
    return plan(
      layout.root,
      registry,
      { roles, harness, held: true, config: layout.config, settings },
      candidates,
      all,
    );
  });
  const namespace = sessionNamespace(settings);
  const sessions = new Set([`codex-${namespace}`, `claude-${namespace}`]);
  return inventory.map((entry) => {
    const { pane, role, harness, id, options, values, frontends } = entry;
    if (
      !sessions.has(entry.session) &&
      !slots.some(
        (slot) =>
          slot.id &&
          (slot.id === id ||
            frontends.some((frontend) => frontend.id === slot.id)),
      )
    )
      return { pane, status: "skipped" };
    const matching = slots.filter(
      (slot) =>
        slot.pane === pane && slot.role === role && slot.harness === harness,
    );
    const slot = matching[0];
    let reason;
    if (entry.conflict) reason = entry.conflict;
    else if (
      matching.length !== 1 ||
      slot.id !== id ||
      slot.harness !== harness
    )
      reason = "Pane markers do not match an exact registry binding";
    else if (!["live", "dead"].includes(slot.state))
      reason = slot.reason ?? "Pane identity is ambiguous";
    else if (
      (slot.state === "dead" || values[2] !== null) &&
      !recordedMarker(values[2], registry, role, harness, id)
    )
      reason =
        "Deterministic session marker does not match the registry binding";
    else if (slot.state === "live" && !Number.isSafeInteger(frontends[0]?.pid))
      reason = "Exact frontend process is unavailable";
    const hasOld = options.some(([old]) => old !== null);
    return {
      pane,
      role,
      status: hasOld ? (reason ? "blocked" : "planned") : "skipped",
      ...(hasOld && reason ? { reason } : {}),
      options,
      values,
      identity: JSON.stringify([
        role,
        harness,
        id,
        slot?.state,
        slot?.cwd,
        entry.session,
        entry.name,
        entry.dead,
        entry.shell,
        frontends[0]?.pid,
      ]),
    };
  });
}

function sameObservation(expected, actual, options) {
  return (
    actual?.status === "planned" &&
    actual.identity === expected.identity &&
    JSON.stringify(actual.options) === JSON.stringify(options)
  );
}

export async function migrateSessionMarkers(
  layout,
  registry,
  {
    apply = false,
    tmux = tmuxCommand,
    settings = readWorkspaceSettings(layout.root).sessions,
    processes = readProcesses,
    panes = inspectPanes,
    verifyRegistry = () => {},
    roleRenames = {},
  } = {},
) {
  const names = Object.entries(roleRenames);
  const canonical = /^[A-Za-z0-9][A-Za-z0-9_./-]*$/;
  if (
    names.some(
      ([from, to]) =>
        !canonical.test(from) ||
        typeof to !== "string" ||
        !canonical.test(to) ||
        Object.hasOwn(registry.roles, from) ||
        !Object.hasOwn(registry.roles, to),
    ) ||
    new Set(names.map(([, to]) => to)).size !== names.length
  )
    throw new Error(
      "Role renames must map absent stored roles to distinct registered roles",
    );
  const read = () => {
    verifyRegistry();
    return observations(
      layout,
      registry,
      settings,
      tmux,
      processes,
      panes,
      roleRenames,
    );
  };
  const inventory = read();
  const blocked = inventory.some((entry) => entry.status === "blocked");
  const results = [];
  for (const original of inventory) {
    const { pane, role, status, reason, options, values } = original;
    const result = {
      pane,
      ...(role ? { role } : {}),
      status,
      ...(reason ? { reason } : {}),
    };
    results.push(result);
    if (!apply || blocked || status !== "planned") continue;

    const observe = () => read().find((entry) => entry.pane === pane);
    if (!sameObservation(original, observe(), options)) {
      Object.assign(result, {
        status: "blocked",
        reason: "Pane changed before copying options",
      });
      continue;
    }
    const copied = options.map(([old], index) => [old, values[index]]);
    try {
      for (const [index, [oldKey, key]] of pairs.entries()) {
        const [old, current] = options[index];
        if (old !== null && current === null) {
          if (option(tmux, pane, oldKey) !== old)
            throw new Error("Old pane option changed before copying");
          // Expand opaque source values in tmux. Only computed role keys and hashes go in argv.
          const value = values[index] === old ? `#{${oldKey}}` : values[index];
          tmux(["set-option", "-pFo", "-t", pane, key, value]);
        }
      }
      if (!sameObservation(original, observe(), copied))
        throw new Error(
          "Pane or copied options changed before removing old options",
        );

      for (const [index, [oldKey, newKey]] of pairs.entries()) {
        const [old, current] = copied[index];
        if (old === null) continue;
        verifyRegistry();
        if (
          option(tmux, pane, oldKey) !== old ||
          option(tmux, pane, newKey) !== current
        )
          throw new Error("Pane options changed before removing an old option");
        tmux(["set-option", "-pu", "-t", pane, oldKey]);
        if (
          option(tmux, pane, oldKey) !== null ||
          option(tmux, pane, newKey) !== current
        )
          throw new Error("Could not verify removal of an old pane option");
      }
      result.status = "migrated";
    } catch (error) {
      Object.assign(result, { status: "blocked", reason: error.message });
    }
  }
  return { applied: apply && !blocked, panes: results };
}
