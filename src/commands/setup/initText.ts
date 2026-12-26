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
  readonly to: string;
}

const ACTIONS: Readonly<Record<string, string>> = {
  create: "Created",
  preserve: "Kept",
  update: "Updated",
};

export function fileLine({ action, path }: File): string {
  return action === "preserve-tracked"
    ? `Kept ${path}, which Git tracks: add its section yourself, from init --format json`
    : `${ACTIONS[action]} ${path}`;
}

function kitLines(kit: Kit | null): string[] {
  if (kit === null) {
    return [];
  }
  const { files, from, to } = kit;
  return [
    from === null
      ? `Installed coordination-kit ${to}`
      : `Upgraded coordination-kit from ${from} to ${to}`,
    ...files.map(fileLine),
  ];
}

/** The paths of the files that a command created or updated. */
export const writtenPaths = (files: readonly File[]): string[] =>
  files.filter(({ action }) => action === "create" || action === "update").map(({ path }) => path);

/** What to do after a command: the files to commit and the commands to run. */
export function nextSteps(commit: readonly string[], next: readonly string[] = []): string[] {
  const files = [commit.slice(0, -1).join(", "), ...commit.slice(-1)]
    .filter((part) => part !== "")
    .join(" and ");
  const committing = files === "" ? "" : ` commit ${files}`;
  if (next.length === 0) {
    return committing === "" ? [] : [`Next:${committing}`];
  }
  return [
    `Next:${committing}${committing === "" ? "" : ", then run:"}`,
    ...next.map((command) => `    ${command}`),
  ];
}

/** A managed AGENTS.md section, and the exclude file of what Git should ignore. */
function instructionsLines(file: File, localExclude: string | null, link?: File | null): string[] {
  return [
    fileLine(file),
    ...(link == null ? [] : [fileLine(link)]),
    ...(localExclude === null ? [] : [fileLine({ action: "update", path: localExclude })]),
  ];
}

/** `init` of a single-project root. */
export function initText({
  commit,
  configFile,
  duplicate,
  kit,
  scaffold,
}: {
  readonly commit: readonly string[];
  readonly configFile: string;
  readonly duplicate: boolean;
  readonly kit: Kit | null;
  readonly scaffold: {
    readonly createWorkDirectory: boolean;
    readonly roleInstructions: readonly File[];
    readonly instructions: File;
    readonly localExclude: string | null;
    readonly next: readonly string[];
    readonly workDirectory: string;
  };
}): string {
  const { createWorkDirectory, instructions, localExclude, next, roleInstructions, workDirectory } =
    scaffold;
  return textOf([
    ...kitLines(kit),
    fileLine({ action: duplicate ? "preserve" : "create", path: configFile }),
    // A folder, unlike the other paths.
    fileLine({
      action: createWorkDirectory ? "create" : "preserve",
      path: join(workDirectory, "/"),
    }),
    ...roleInstructions.map(fileLine),
    ...instructionsLines(instructions, localExclude),
    ...nextSteps(commit, next),
  ]);
}

/** `init` of a workspace of several projects. */
export function initWorkspaceText({
  commit,
  configFile,
  instructions,
  kit,
  unavailable,
}: {
  readonly commit: readonly string[];
  readonly configFile: string;
  readonly instructions: readonly (File & {
    readonly link: File | null;
    readonly localExclude: string | null;
  })[];
  readonly kit: Kit | null;
  readonly unavailable: readonly { readonly project: string; readonly reason: string }[];
}): Rendered {
  return withCauses(
    [
      ...kitLines(kit),
      fileLine({ action: "preserve", path: configFile }),
      ...instructions.flatMap((file) => instructionsLines(file, file.localExclude, file.link)),
      ...nextSteps(commit),
    ],
    unavailable.map(({ project, reason }) =>
      problemLine("warning", project, "skipped: its checkout is unavailable", reason),
    ),
  );
}
