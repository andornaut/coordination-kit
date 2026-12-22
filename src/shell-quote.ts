/** VALUE as one word of a shell command. */
export function quote(value: unknown): string {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}
