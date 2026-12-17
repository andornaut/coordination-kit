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
 * state: {revision, roles: [entries], apps?: [{app, path}], codexControlSocket?,
 * stateDir?, root?, questions?: [], paused?: boolean}. Like Coordination Kit, the
 * port reports the --root it was given and a state directory beneath it unless the
 * state overrides them. Tests mutate state between calls to simulate concurrent writes.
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
        apps: state.apps ?? [],
        roles: state.roles,
      };
    else if (command === "question list")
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
