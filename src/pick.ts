import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline";

import { EXIT_OK, UsageError, workspaceRoot } from "./command-line.ts";
import { readRoleList, resolveAddresses, roleEntry } from "./coordination-cli.ts";
import { sessionGroup } from "./session-group.ts";
import { inspectPanes, processes, runTmux } from "./session-observation.ts";
import { plan } from "./session-plan.ts";
import type { Ports, Request, Session, Tmux } from "./types.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

async function readSelection(): Promise<string | undefined> {
  const input = createInterface({ input: stdin, terminal: false });
  stdout.write("Select a number or press Enter to cancel: ");
  try {
    return (await input[Symbol.asyncIterator]().next()).value;
  } finally {
    input.close();
  }
}

function clientAtPane(tmux: Tmux, pane: string): string {
  const clients = tmux(["list-clients", "-F", "#{q:client_name} | #{pane_id}"])
    .split("\n")
    .flatMap((row) => {
      const [name, id] = row.split(" | ");
      return id === pane && name ? [name.replace(/\\(.)/gu, "$1")] : [];
    });
  if (clients.length !== 1 || !clients[0]) {
    throw new UsageError("Open the picker from a pane viewed by exactly one tmux client", "pick");
  }
  return clients[0];
}

export async function runPick(
  ports: Ports,
  request: Request,
  choose = readSelection,
): Promise<number> {
  const env = ports.env ?? process.env;
  const sourcePane = env.TMUX_PANE;
  if (!env.TMUX || !sourcePane || !/^%\d+$/.test(sourcePane)) {
    throw new UsageError("Open the picker inside an attached tmux session", "pick");
  }
  if (choose === readSelection && (!stdin.isTTY || !stdout.isTTY)) {
    throw new UsageError("The picker needs an interactive terminal", "pick");
  }
  const root = workspaceRoot(env, request);
  const tmux = ports.tmux ?? runTmux;
  const client = clientAtPane(tmux, sourcePane);
  const observe = (addresses: string[]) => {
    const list = readRoleList(ports, root);
    const roles = addresses.length ? resolveAddresses(list, addresses) : Object.keys(list.roles);
    const settings = (ports.readWorkspaceSettings ?? readWorkspaceSettings)(root);
    const all = (ports.processes ?? (() => processes("/proc", list.codexControlSocket)))();
    const panes = (ports.panes ?? ((items) => inspectPanes(items, tmux)))(all);
    const sessions = roles.length
      ? plan(list, { roles, settings, includeUnbound: true }, panes, all)
      : [];
    const pid = (session: Session) =>
      panes.find((pane) => pane.pane === session.pane)?.frontends[0]?.pid;
    return { list, sessions, pid };
  };

  const { list, pid, sessions } = observe(request.addresses);
  const groups = Map.groupBy(sessions, (session) =>
    sessionGroup(list, roleEntry(list, session.role)),
  );
  const output = ports.output ?? console.log;
  const choices: { session: Session; pid: number }[] = [];
  for (const [group, members] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    output(group);
    for (const session of members) {
      const frontend = pid(session);
      if (session.state === "live" && session.pane && frontend) {
        output(
          `  ${choices.push({ session, pid: frontend })}  ${session.role} (${session.harness})`,
        );
      } else {
        const state =
          session.state === "blocked"
            ? "unverified"
            : session.state === "unbound"
              ? "unbound"
              : "dormant";
        output(`     ${session.role} (${session.harness}) [${state}]`);
      }
    }
  }
  if (!choices.length) {
    output("No verified live panes");
    return EXIT_OK;
  }
  const answer = (await choose())?.trim();
  if (!answer) {
    return EXIT_OK;
  }
  const choice = /^\d+$/.test(answer) ? choices[Number(answer) - 1] : undefined;
  if (!choice?.session.pane) {
    throw new UsageError("Select a listed number", "pick");
  }

  const { pane: targetPane } = choice.session;
  const target = choice.session;
  const current = observe([target.role]);
  const [live] = current.sessions;
  if (
    current.list.revision !== list.revision ||
    live?.state !== "live" ||
    live.id !== target.id ||
    live.harness !== target.harness ||
    live.cwd !== target.cwd ||
    live.pane !== targetPane ||
    current.pid(live) !== choice.pid ||
    clientAtPane(tmux, sourcePane) !== client
  ) {
    throw new Error("The session or tmux client changed. Open the picker again.");
  }
  tmux(["switch-client", "-c", client, "-t", targetPane]);
  return EXIT_OK;
}
