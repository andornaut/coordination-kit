// The exact Coordination Kit command an agent runs, as a shell reads it.

/** A word the shell reads back unchanged: as is when it is plain, else single-quoted. */
export function shellWord(word: string): string {
  return /^[\w@%+=:,./-]+$/u.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

/** The invoked entry with the absolute root, or the installed command for in-process callers. */
export function command(entry: string | undefined, root: string, args: string): string {
  const cli = entry === undefined ? "coordination-kit" : `node ${shellWord(entry)}`;
  return `${cli} --workspace ${shellWord(root)} ${args}`;
}
