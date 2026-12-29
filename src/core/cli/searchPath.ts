// Where commands are looked for. A program that the system starts, such as a Pi Roam server under systemd or
// launchd, has a PATH without the folders that a login shell adds, and there the harnesses are.
import { dirname, join } from "node:path";

import { readUserConfig } from "../configuration/userConfig.ts";
import { homeFolder } from "../home.ts";

/** The folders that the user configured. The commands that use the configuration report an invalid one. */
function configured(): readonly string[] {
  try {
    return readUserConfig().searchPath;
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
    join(homeFolder(), ".local", "bin"),
    dirname(process.execPath),
    ...(process.platform === "darwin" ? ["/opt/homebrew/bin"] : []),
    "/usr/local/bin",
  ];
  const folders = [...configured(), ...path.split(":").filter(Boolean), ...usual];
  return [...new Set(folders)].join(":");
}
