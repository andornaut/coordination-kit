import { join } from "node:path";

// A Coordination Kit 20 CLI port that serves its JSON output from a mutable state.

export function roleEntry(address, fields = {}) {
  return {
    address,
    app: address,
    role: null,
    default: true,
    harness: "codex",
    worktree: "/workspace",
    cwd: "/workspace",
    ...fields,
    conversations: { claude: null, codex: null, ...fields.conversations },
  };
}

/**
 * state: {revision, roles: [entries], codexControlSocket?, stateDir?, root?,
 * questions?: [], paused?: boolean}. Like Coordination Kit, the port reports the
 * --root it was given, a state directory beneath it, and every app of the listed
 * roles, with a path only for apps with named roles. Tests mutate state between
 * calls to simulate concurrent writes.
 */
export function coordinationKit(state) {
  const calls = [];
  const port = (root, args) => {
    calls.push({ root, args });
    const command = args.slice(0, 2).join(" ");
    let reply;
    if (command === "role list")
      reply = {
        revision: state.revision,
        root: state.root ?? root,
        stateDir: state.stateDir ?? join(root, ".coordination-kit"),
        codexControlSocket: state.codexControlSocket ?? null,
        apps: [...new Set(state.roles.map((entry) => entry.app))].map((app) => {
          const named = state.roles.find(
            (entry) => entry.app === app && entry.role !== null,
          );
          return { app, path: named ? named.cwd : null };
        }),
        roles: state.roles,
      };
    else if (command === "role check") {
      // The real output shape is unconfirmed; Workspace Kit passes it through.
      const addresses = args.slice(2);
      const roles = state.roles
        .filter(
          (entry) => !addresses.length || addresses.includes(entry.address),
        )
        .map((entry) => ({
          address: entry.address,
          passed: entry.conversations[entry.harness] !== null,
        }));
      return {
        status: roles.every((role) => role.passed) ? 0 : 1,
        stdout: JSON.stringify({ roles }),
        stderr: "",
      };
    } else if (command === "question list")
      reply = { schema: 1, questions: state.questions ?? [] };
    else if (command === "wake status") reply = { paused: !!state.paused };
    else if (command === "wake pause" || command === "wake resume") {
      state.paused = command === "wake pause";
      reply = { paused: state.paused };
    } else
      return { status: 2, stdout: "", stderr: `unknown command ${command}` };
    return { status: 0, stdout: JSON.stringify(reply), stderr: "" };
  };
  return Object.assign(port, { calls, state });
}

/** Wrap a Coordination Kit port so that `role check` fails for the given addresses. */
export function failingRoleCheck(ck, addresses) {
  const checks = [];
  const port = (root, args, env) => {
    if (args[0] !== "role" || args[1] !== "check") return ck(root, args, env);
    checks.push(args.slice(2));
    const failing = args
      .slice(2)
      .filter((address) => addresses.includes(address));
    return failing.length
      ? {
          status: 1,
          stdout: JSON.stringify({ failing, reason: "socket unavailable" }),
          stderr: "",
        }
      : ck(root, args, env);
  };
  return Object.assign(port, { checks });
}

/**
 * A workspace Delivery Kit port that answers `delivery-kit status` for the given
 * lanes and `delivery-kit check` with checkError on stderr, or success.
 */
export function deliveryKitStatus(lanes, checkError) {
  const calls = [];
  const port = (args, env) => {
    calls.push({ args, env });
    if (args[0] === "check")
      return checkError
        ? { status: 1, stdout: "", stderr: `delivery-kit: ${checkError}\n` }
        : { status: 0, stdout: "", stderr: "" };
    const apps = lanes.map(({ app, path }) => ({
      appId: app,
      status: "not running",
      runner_lock_held: false,
      loop_lock_held: false,
      path,
      bus: join(path, ".bus"),
    }));
    return { status: 0, stdout: JSON.stringify({ schema: 1, apps }) };
  };
  return Object.assign(port, { calls });
}
