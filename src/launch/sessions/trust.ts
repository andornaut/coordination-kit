// Whether a harness may trust a directory. Only the user decides that: with --trust on the command
// line, at the terminal that start runs in, or in advance with trustedParents.
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline/promises";

import { roleOf } from "../../core/address.ts";
import { shellWord } from "../../core/cli/command.ts";
import { isBelowParent } from "../../core/configuration/userConfig.ts";
import type { Harness } from "../../registry/schema.ts";
import { ProblemError } from "../problems.ts";
import { Refusal } from "../refusal.ts";
import type { StartRequest, SystemPorts } from "../types.ts";
import { kitCommand } from "../workspace.ts";

/** Ask at the terminal, or undefined unless both STDIN and STDERR are one. */
export function terminalQuestion(
  stdin: NodeJS.ReadStream = process.stdin,
  stderr: NodeJS.WriteStream = process.stderr,
): SystemPorts["ask"] {
  if (!stdin.isTTY || !stderr.isTTY) {
    return undefined;
  }
  return (question) =>
    new Promise((resolve) => {
      const terminal = createInterface({ input: stdin, output: stderr });
      // The end of the input is no answer.
      terminal.once("close", () => resolve(""));
      void terminal.question(question).then((answer) => {
        resolve(answer);
        terminal.close();
      });
    });
}

/** The user's agreement that HARNESS trusts directories. */
export class Trust {
  readonly #ask: SystemPorts["ask"];
  readonly #entry: Pick<SystemPorts, "entry">;
  readonly #request: Omit<StartRequest, "names">;
  readonly #harness: Harness;
  readonly #parents: readonly string[];
  #needed: string[];
  readonly #named: Set<string>;
  #answer: Promise<boolean> | undefined;

  /** DIRECTORIES are those that HARNESS can ask about for the selected sessions, and PARENTS the trusted ones. */
  constructor(
    ask: SystemPorts["ask"],
    entry: Pick<SystemPorts, "entry">,
    request: Omit<StartRequest, "names">,
    harness: Harness,
    directories: string[],
    parents: readonly string[],
  ) {
    this.#ask = ask;
    this.#entry = entry;
    this.#request = request;
    this.#harness = harness;
    this.#parents = parents;
    this.#needed = this.#open(directories);
    this.#named = new Set(request.trust.map(realPath));
  }

  /** Refuse a --trust of TRUST that is not one of DIRECTORIES, those of every selected session. */
  static assertUsed(trust: string[], directories: string[]): void {
    const used = new Set(directories.map(realPath));
    for (const directory of trust.map(realPath)) {
      if (!used.has(directory)) {
        throw new Refusal(
          "trust-unused",
          `no selected session uses the --trust directory ${directory}`,
          { path: directory },
        );
      }
    }
  }

  /** Name only DIRECTORIES from now on, because the harness is known to trust the others. */
  narrow(directories: string[]): void {
    this.#needed = this.#open(directories);
  }

  /** The real paths of those of DIRECTORIES that no trusted parent covers. */
  #open(directories: string[]): string[] {
    const open = directories.filter((directory) => !isBelowParent(directory, this.#parents));
    return [...new Set(open.map(realPath))];
  }

  /** Whether the user agreed to DIRECTORY before the start, with --trust or trustedParents. */
  covers(directory: string): boolean {
    return this.#named.has(realPath(directory)) || isBelowParent(directory, this.#parents);
  }

  /**
   * Whether the user agrees to DIRECTORY. Asks once, for every directory that --trust did not name.
   * One below a trusted parent counts as named.
   */
  async allows(directory: string): Promise<boolean> {
    const path = realPath(directory);
    if (this.covers(directory)) {
      return true;
    }
    if (!this.#ask || !this.#needed.includes(path)) {
      return false;
    }
    const others = this.#needed.filter((needed) => !this.#named.has(needed));
    this.#answer ??= this.#ask(
      `Trust ${others.join(", ")}, with any skills and plugins in there, for ${this.#harness}? [y/N] `,
    ).then((answer) => /^y(?:es)?$/i.test(answer.trim()));
    return this.#answer;
  }

  /** The error for DIRECTORY, with the command that states the user's agreement. */
  refusal(directory: string): ProblemError {
    const { harness, root, task, work } = this.#request;
    // Only Codex asks before it has the session, and one that exists refuses a choice.
    const choice = (this.#harness === "codex" && this.#request.choice) || {};
    // Codex also asks before the one-off session has its task or item, and its address.
    const oneOff =
      this.#harness !== "codex"
        ? []
        : work !== undefined
          ? [`--work ${work.item}${work.reassign ? " --reassign" : ""}`]
          : task !== undefined
            ? ["--task TEXT"]
            : [];
    const { addresses } = this.#request;
    const args = [
      "session start",
      ...(oneOff.length ? addresses.map(roleOf) : addresses),
      ...(harness === undefined ? [] : [`--harness ${harness}`]),
      ...(choice.model === undefined ? [] : [`--model ${shellWord(choice.model)}`]),
      ...(choice.effort === undefined ? [] : [`--effort ${choice.effort}`]),
      ...oneOff,
      ...this.#needed.map((path) => `--trust ${shellWord(path)}`),
    ].join(" ");
    return new ProblemError(
      `${this.#harness} does not trust ${directory}. Ask the user whether to trust ` +
        `${this.#needed.join(", ")}, with any skills and plugins in there. ` +
        `Only if they agree, run ${kitCommand(root, this.#entry, args)}`,
      "directory-not-trusted",
    );
  }
}

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // A missing directory is reported where it is used.
    return path;
  }
}
