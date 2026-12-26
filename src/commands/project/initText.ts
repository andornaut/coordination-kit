// The text forms of `init`: one line per file with what was done to it.
import { join } from "node:path";

import type { Rendered } from "../../core/cli/io.ts";
import { problemLine, textOf, withCauses } from "../../core/cli/text.ts";

export interface File {
  readonly action: string;
  readonly path: string;
}

/** The copy of the kit that `init` installed at the root. */
export interface Kit {
  readonly files: readonly File[];
  /** The version it replaced, or null without one. */
  readonly from: string | null;
  /** The command that starts the sessions stopped for an upgrade. */
  readonly next: string | null;
  readonly to: string;
}

const ACTIONS: Readonly<Record<string, string>> = {
  create: "Created",
  preserve: "Kept",
  update: "Updated",
};

function fileLine({ action, path }: File): string {
  return action === "preserve-tracked"
    ? `Kept ${path}, which Git tracks: add its section yourself, from init --format json`
    : `${ACTIONS[action]} ${path}`;
}

function kitLines(kit: Kit | null): string[] {
  if (kit === null) {
    return [];
  }
  const { files, from, next, to } = kit;
  return [
    from === null
      ? `Installed coordination-kit ${to}`
      : `Upgraded coordination-kit from ${from} to ${to}`,
    ...files.map(fileLine),
    ...(next === null ? [] : [`Start its sessions again: ${next}`]),
  ];
}

const nextLines = (next: readonly string[]): string[] => next.map((command) => `    ${command}`);

/** A managed AGENTS.md section, and the exclude file of what Git should ignore. */
function instructionsLines(file: File, localExclude: string | null): string[] {
  return [
    fileLine(file),
    ...(localExclude === null ? [] : [fileLine({ action: "update", path: localExclude })]),
  ];
}

/** `init` of a standalone root. */
export function initText({
  configFile,
  duplicate,
  kit,
  scaffold,
}: {
  readonly configFile: string;
  readonly duplicate: boolean;
  readonly kit: Kit | null;
  readonly scaffold: {
    readonly createWorkDirectory: boolean;
    readonly crewInstructions: readonly File[];
    readonly instructions: File;
    readonly localExclude: string | null;
    readonly next: readonly string[];
    readonly workDirectory: string;
  };
}): string {
  const { createWorkDirectory, crewInstructions, instructions, localExclude, next, workDirectory } =
    scaffold;
  return textOf([
    ...kitLines(kit),
    fileLine({ action: duplicate ? "preserve" : "create", path: configFile }),
    // A folder, unlike the other paths.
    fileLine({
      action: createWorkDirectory ? "create" : "preserve",
      path: join(workDirectory, "/"),
    }),
    ...crewInstructions.map(fileLine),
    ...instructionsLines(instructions, localExclude),
    "Next, in an agent session:",
    ...nextLines(next),
  ]);
}

const CHANGES: Readonly<Record<string, string>> = {
  added: "Added app",
  "crews-added": "Added crews to app",
  unchanged: "Kept app",
};

/** `init` of a workspace: `changes` are the apps of its PATHs. */
export function initWorkspaceText({
  changes,
  configFile,
  duplicate,
  files,
  instructions,
  kit,
  next,
  unavailable,
}: {
  readonly changes: readonly {
    readonly action: string;
    readonly app: string;
    readonly path: string;
  }[];
  readonly configFile: string;
  readonly duplicate: boolean;
  readonly files: readonly File[];
  readonly instructions: readonly (File & { readonly localExclude: string | null })[];
  readonly kit: Kit | null;
  readonly next: readonly string[];
  readonly unavailable: readonly { readonly app: string; readonly reason: string }[];
}): Rendered {
  return withCauses(
    [
      ...kitLines(kit),
      ...changes.map(({ action, app, path }) => `${CHANGES[action]} ${app}, ${path}`),
      ...(duplicate ? [fileLine({ action: "preserve", path: configFile })] : []),
      ...files.map(fileLine),
      ...instructions.flatMap((file) => instructionsLines(file, file.localExclude)),
      ...(next.length === 0 ? [] : ["Next:", ...nextLines(next)]),
    ],
    unavailable.map(({ app, reason }) =>
      problemLine("warning", app, "skipped: its checkout cannot be read", reason),
    ),
  );
}
