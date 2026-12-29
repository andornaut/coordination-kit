// Where commands are looked for. A program that the system starts, such as a Pi Roam server under systemd or
// launchd, has a PATH without the folders that a login shell adds, and there the harnesses are.
import { commandFolders } from "../../../extensions/pi-roam/root.ts";
import { homeFolder } from "../home.ts";

/** The folders that the user configured, those of PATH, and the usual ones of installed commands. */
export function searchPath(path = ""): string {
  return [...new Set(commandFolders(path, homeFolder()))].join(":");
}
