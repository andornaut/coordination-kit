// The exact Coordination Kit command an agent runs, as a shell reads it.
import { usesCommand } from "../../../extensions/pi-roam/root.ts";
import { userCommand } from "./installed.ts";

/** A word the shell reads back unchanged: as is when it is plain, else single-quoted. */
export function shellWord(word: string): string {
  return /^[\w@%+=:,./-]+$/u.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

/** The installed command by the path of its link, which an upgrade keeps: a shell can lack it on PATH. */
const installed = (): string => shellWord(userCommand(process.env.PATH) ?? "coordination-kit");

/**
 * The invoked entry with the absolute root, or the installed command for a root that uses it. In-process
 * callers have no entry.
 */
export function command(entry: string | undefined, root: string, args: string): string {
  const cli = usesCommand(root)
    ? installed()
    : entry === undefined
      ? "coordination-kit"
      : `node ${shellWord(entry)}`;
  return `${cli} --workspace ${shellWord(root)} ${args}`;
}
