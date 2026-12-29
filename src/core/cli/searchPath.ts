// Where commands are looked for. A program that the system starts, such as a Pi Roam server under systemd or
// launchd, has a PATH without the folders that a login shell adds, and there the harnesses are.
import { dirname, isAbsolute, join } from "node:path";

/**
 * The PATH of ENV with the usual folders of installed commands after its own: the user's, that of the
 * running Node, whose npm installs there, and Homebrew's.
 */
export function searchPath({ HOME = "", PATH = "" }: NodeJS.ProcessEnv): string {
  const own = PATH.split(":").filter(Boolean);
  const usual = [
    ...(isAbsolute(HOME) ? [join(HOME, ".local", "bin")] : []),
    dirname(process.execPath),
    ...(process.platform === "darwin" ? ["/opt/homebrew/bin"] : []),
    "/usr/local/bin",
  ];
  return [...own, ...usual.filter((folder) => !own.includes(folder))].join(":");
}
