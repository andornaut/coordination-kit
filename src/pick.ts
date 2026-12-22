import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline";

import { EXIT_OK, UsageError, workspaceRoot } from "./command-line.ts";
import { readCrewList, sameSession, selectedCrews, selectedSessions } from "./coordination-cli.ts";
import { sessionGroup } from "./session-group.ts";
import { inspectPanes, observeSessions, runTmux } from "./session-observation.ts";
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
  const settings = (ports.readWorkspaceSettings ?? readWorkspaceSettings)(root);
  const observe = (selection: Request) => {
    const list = readCrewList(ports, root);
    const names = selectedSessions(list, selection);
    const panes = ports.panes ?? ((all) => inspectPanes(all, tmux));
    return { list, sessions: observeSessions(list, settings, { ...ports, panes }, names) };
  };

  const { list, sessions } = observe(request);
  const groups = new Map<string, Session[]>();
  for (const crew of selectedCrews(list, request)) {
    const group = sessionGroup(list, crew);
    const members = sessions.filter((session) => session.crew === crew.address);
    groups.set(group, [...(groups.get(group) ?? []), ...members]);
  }
  const output = ports.output ?? console.log;
  const choices: Session[] = [];
  for (const [group, members] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    output(group);
    for (const session of members) {
      const { harness, name, pane, state } = session;
      if (state === "live" && pane) {
        output(`  ${choices.push(session)}  ${name} (${harness})`);
      } else {
        output(`     ${name} (${harness}) [${state === "blocked" ? "unverified" : "dormant"}]`);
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
  if (!choice?.pane) {
    throw new UsageError("Select a listed number", "pick");
  }

  const { name, pane } = choice;
  const current = observe({ ...request, names: [name] });
  const [live] = current.sessions;
  if (
    !sameSession(list, current.list, name) ||
    live?.state !== "live" ||
    live.pane !== pane ||
    live.frontendPid !== choice.frontendPid ||
    clientAtPane(tmux, sourcePane) !== client
  ) {
    throw new Error("The session or tmux client changed. Open the picker again.");
  }
  tmux(["switch-client", "-c", client, "-t", pane]);
  return EXIT_OK;
}
