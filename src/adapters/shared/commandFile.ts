import { accessSync, constants } from "node:fs";
import { isAbsolute, join } from "node:path";

export function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The file of the command NAME on the PATH of ENV, or null. */
export const commandFile = ({ PATH = "" }: NodeJS.ProcessEnv, name: string): string | null =>
  PATH.split(":")
    .filter(isAbsolute)
    .map((directory) => join(directory, name))
    .find(isExecutable) ?? null;
