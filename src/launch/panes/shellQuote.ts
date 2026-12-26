/** VALUE as one word of a shell command. */
export function quote(value: unknown): string {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

/** The command that runs KIT of the workspace ROOT with ARGS from any directory. */
export const kitCommand = (root: string, kit: string, args: string): string =>
  `npm --prefix ${quote(root)} exec -- ${kit} ${args} --root ${quote(root)}`;

/** The full form of a `workspace-kit` command, for the user to copy. */
export const workspaceCommand = (root: string, args: string): string =>
  kitCommand(root, "workspace-kit", args);
