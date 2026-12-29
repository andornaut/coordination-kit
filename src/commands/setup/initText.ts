// The text forms of `init`: one line per file with what was done to it.
import { dirname, join } from "node:path";

import type { Rendered } from "../../core/cli/io.ts";
import { problemLine, textOf, withCauses, workspaceTitle } from "../../core/cli/text.ts";
import { checkoutFiles } from "./checkouts.ts";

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

export const fileLine = ({ action, path }: File): string => `${ACTIONS[action]} ${path}`;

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

/** What the user can tell an agent that the kit did not start; `join` is the command it runs. */
export const joinLines = (join: string): string[] => [
  "To let an agent that you opened yourself take part, tell it:",
  `    Run \`${join}\` and follow what it prints.`,
];

/** The first line of `init`, by the configuration in the folder of the workspace. */
const workspaceLine = (configFile: string): string =>
  `Workspace ${workspaceTitle({ workspace: dirname(configFile) })}`;

/** `init` of a single-project root. */
export function initText({
  commit,
  configFile,
  duplicate,
  join: joining,
  kit,
  scaffold,
}: {
  readonly commit: readonly string[];
  readonly configFile: string;
  readonly duplicate: boolean;
  readonly join: string;
  readonly kit: Kit | null;
  readonly scaffold: {
    readonly createWorkDirectory: boolean;
    readonly roleInstructions: readonly File[];
    readonly localExclude: string | null;
    readonly next: readonly string[];
    readonly workDirectory: string;
  };
}): string {
  const { createWorkDirectory, localExclude, next, roleInstructions, workDirectory } = scaffold;
  return textOf([
    workspaceLine(configFile),
    ...kitLines(kit),
    fileLine({ action: duplicate ? "preserve" : "create", path: configFile }),
    // A folder, unlike the other paths.
    fileLine({
      action: createWorkDirectory ? "create" : "preserve",
      path: join(workDirectory, "/"),
    }),
    ...roleInstructions.map(fileLine),
    ...checkoutFiles({ link: null, localExclude }).map(fileLine),
    ...nextSteps(commit, next),
    ...joinLines(joining),
  ]);
}

/** `init` of a workspace of several projects. */
export function initWorkspaceText({
  checkouts,
  commit,
  configFile,
  join: joining,
  kit,
  unavailable,
}: {
  readonly commit: readonly string[];
  readonly checkouts: readonly {
    readonly link: File | null;
    readonly localExclude: string | null;
  }[];
  readonly configFile: string;
  readonly join: string;
  readonly kit: Kit | null;
  readonly unavailable: readonly { readonly project: string; readonly reason: string }[];
}): Rendered {
  return withCauses(
    [
      workspaceLine(configFile),
      ...kitLines(kit),
      fileLine({ action: "preserve", path: configFile }),
      ...checkouts.flatMap(checkoutFiles).map(fileLine),
      ...nextSteps(commit),
      ...joinLines(joining),
    ],
    unavailable.map(({ project, reason }) =>
      problemLine("warning", project, "skipped: its checkout is unavailable", reason),
    ),
  );
}
