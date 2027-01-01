// The files of a root that the launch layer uses: its own state directory and the CLI.
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { usesCommand } from "../../extensions/pi-roam/root.ts";
import { command, shellWord } from "../core/cli/command.ts";
import { installedCopy, userCommand } from "../core/cli/installed.ts";
import { STATE_DIR_NAME } from "../core/configuration/layout.ts";
import type { Layout, SystemPorts } from "./types.ts";

/** The root and the private directory of the launch layer in it. */
export function workspaceLayout({ root }: { readonly root: string }): Layout {
  return { root, stateDir: resolve(root, STATE_DIR_NAME, "launch") };
}

type Entry = Pick<SystemPorts, "entry">;

/** The command that ROOT uses, or the copy installed there, whose paths stay, else the one that runs now. */
const lastingCli = (root: string, { entry }: Entry): string | undefined =>
  usesCommand(root) ? userCommand(process.env.PATH) : (installedCopy(root)?.cli ?? entry);

/** The CLI file for a process that ROOT starts later, which must exist. */
export function laterCli(root: string, ports: Entry): string {
  const cli = lastingCli(root, ports);
  if (cli === undefined || !existsSync(cli)) {
    throw new Error(`the CLI that would run is missing${cli === undefined ? "" : `: ${cli}`}`);
  }
  return cli;
}

/** The file NAME of the kit that a harness of ROOT starts beside itself, or null when that kit has none. */
export function laterFile(root: string, ports: Entry, name: string): string | null {
  const file = join(dirname(realpathSync(laterCli(root, ports))), name);
  return existsSync(file) ? file : null;
}

/** The command ARGS for a hook, whose PATH can lack the `coordination-kit` command. */
export const hookCommand = (root: string, ports: Entry, args: string): string =>
  `node ${shellWord(laterCli(root, ports))} --workspace ${shellWord(root)} ${args}`;

/** The full form of the command ARGS, to copy into any directory of this machine. */
export const kitCommand = (root: string, ports: Entry, args: string): string =>
  command(lastingCli(root, ports), root, args);
