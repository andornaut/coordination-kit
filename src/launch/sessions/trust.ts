// Whether a harness may trust a directory. Only the user decides that: with --trust on the command
// line, or at the terminal that start runs in.
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline/promises";

import { shellWord } from "../../core/cli/command.ts";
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
  readonly #request: StartRequest;
  readonly #harness: Harness;
  #needed: string[];
  readonly #named: Set<string>;
  #answer: Promise<boolean> | undefined;

  /** DIRECTORIES are those that HARNESS can ask about for the selected sessions. */
  constructor(
    ask: SystemPorts["ask"],
    entry: Pick<SystemPorts, "entry">,
    request: StartRequest,
    harness: Harness,
    directories: string[],
  ) {
    this.#ask = ask;
    this.#entry = entry;
    this.#request = request;
    this.#harness = harness;
    this.#needed = [...new Set(directories.map(realPath))];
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
    this.#needed = [...new Set(directories.map(realPath))];
  }

  /**
   * Whether the user agrees to DIRECTORY. Asks once, for every directory that --trust did not name.
   */
  async allows(directory: string): Promise<boolean> {
    const path = realPath(directory);
    if (this.#named.has(path)) {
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
    const { addresses, harness, names, root } = this.#request;
    const args = [
      "session start",
      ...addresses,
      ...names.map((name) => `--session ${name}`),
      ...(harness === undefined ? [] : [`--harness ${harness}`]),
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
