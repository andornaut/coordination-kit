// A Coordination Kit CLI port that serves the assumed JSON shapes from a mutable state.

export function roleEntry(address, fields = {}) {
  return {
    address,
    app: null,
    role: null,
    default: true,
    harness: "codex",
    conversations: {},
    worktree: ".",
    cwd: ".",
    ...fields,
  };
}

/**
 * state: {revision, roles: [entries], questions?: [], paused?: boolean}.
 * Tests mutate state between calls to simulate concurrent Coordination Kit writes.
 */
export function coordinationKit(state) {
  const calls = [];
  const port = (root, args) => {
    calls.push({ root, args });
    const command = args.slice(0, 2).join(" ");
    let reply;
    if (command === "role list")
      reply = { revision: state.revision, roles: state.roles };
    else if (command === "question list")
      reply = { schema: 1, questions: state.questions ?? [] };
    else if (command === "wakes status") reply = { paused: !!state.paused };
    else if (command === "wakes pause" || command === "wakes resume") {
      state.paused = command === "wakes pause";
      reply = { paused: state.paused };
    } else
      return { status: 2, stdout: "", stderr: `unknown command ${command}` };
    return { status: 0, stdout: JSON.stringify(reply), stderr: "" };
  };
  return Object.assign(port, { calls, state });
}
