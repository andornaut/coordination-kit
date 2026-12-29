// The exact Coordination Kit command an agent runs, as a shell reads it.
import { usesCommand } from "../../../extensions/pi-roam/root.ts";

/** A word the shell reads back unchanged: as is when it is plain, else single-quoted. */
export function shellWord(word: string): string {
  return /^[\w@%+=:,./-]+$/u.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * The invoked entry with the absolute root, or the installed command for a root that uses it and for
 * in-process callers.
 */
export function command(entry: string | undefined, root: string, args: string): string {
  const cli =
    entry === undefined || usesCommand(root) ? "coordination-kit" : `node ${shellWord(entry)}`;
  return `${cli} --workspace ${shellWord(root)} ${args}`;
}
