// Where commands are looked for. A program that the system starts, such as a Pi Roam server under systemd or
// launchd, has a PATH without the folders that a login shell adds, and there the harnesses are.
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { readUserConfig } from "../configuration/userConfig.ts";

/** The folders that the user configured. The commands that use the configuration report an invalid one. */
function configured(): readonly string[] {
  try {
    return readUserConfig().searchPath;
  } catch {
    return [];
  }
}

/** The user's own folder of commands. An account without a home folder, as in some containers, has none. */
function own(): readonly string[] {
  try {
    return [join(homedir(), ".local", "bin")];
  } catch {
    return [];
  }
}

/**
 * The folders that the user configured, those of PATH, and the usual ones of installed commands: the user's,
 * that of the running Node, whose npm installs there, and Homebrew's.
 */
export function searchPath(path = ""): string {
  const usual = [
    ...own(),
    dirname(process.execPath),
    ...(process.platform === "darwin" ? ["/opt/homebrew/bin"] : []),
    "/usr/local/bin",
  ];
  const folders = [...configured(), ...path.split(":").filter(Boolean), ...usual];
  return [...new Set(folders)].join(":");
}
