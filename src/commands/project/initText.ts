// The text forms of `init`: one line per file with what was done to it.
import { join } from "node:path";

import type { Rendered } from "../../core/cli/io.ts";
import { problemLine, textOf, withCauses } from "../../core/cli/text.ts";

interface File {
  readonly action: string;
  readonly path: string;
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
  scaffold,
}: {
  readonly configFile: string;
  readonly duplicate: boolean;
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
    fileLine({ action: duplicate ? "preserve" : "create", path: configFile }),
    // A folder, unlike the other paths.
    fileLine({
      action: createWorkDirectory ? "create" : "preserve",
      path: join(workDirectory, "/"),
    }),
    ...crewInstructions.map(fileLine),
    ...instructionsLines(instructions, localExclude),
    "Next, in an agent session:",
    ...next.map((command) => `    ${command}`),
  ]);
}

/** `init` of a workspace of several apps. */
export function initWorkspaceText({
  configFile,
  instructions,
  unavailable,
}: {
  readonly configFile: string;
  readonly instructions: readonly (File & { readonly localExclude: string | null })[];
  readonly unavailable: readonly { readonly app: string; readonly reason: string }[];
}): Rendered {
  return withCauses(
    [
      fileLine({ action: "preserve", path: configFile }),
      ...instructions.flatMap((file) => instructionsLines(file, file.localExclude)),
    ],
    unavailable.map(({ app, reason }) =>
      problemLine("warning", app, "skipped: its checkout cannot be read", reason),
    ),
  );
}
