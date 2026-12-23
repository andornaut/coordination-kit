// Whether a harness may trust a directory. Only the user decides that: with --trust on the command line,
// or at the terminal that start runs in.
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline/promises";

import { UsageError } from "./command-line.ts";
import { quote } from "./shell-quote.ts";
import type { Harness, Ports, Request } from "./types.ts";

/** The harness does not trust a directory, and the user has not agreed to it. */
export class DirectoryNotTrusted extends Error {
  readonly problemCode = "directory-not-trusted";
}

/** Ask at the terminal, or undefined unless both STDIN and STDERR are one. */
export function terminalQuestion(
  stdin: NodeJS.ReadStream = process.stdin,
  stderr: NodeJS.WriteStream = process.stderr,
): Ports["ask"] {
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
  readonly #ask: Ports["ask"];
  readonly #request: Request;
  readonly #harness: Harness;
  #needed: string[];
  readonly #named: Set<string>;
  #answer: Promise<boolean> | undefined;

  /** DIRECTORIES are those that HARNESS can ask about for the selected sessions. */
  constructor(ask: Ports["ask"], request: Request, harness: Harness, directories: string[]) {
    this.#ask = ask;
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
        throw new UsageError("--trust names a directory that no selected session uses", "start");
      }
    }
  }

  /** Name only DIRECTORIES from now on, because the harness is known to trust the others. */
  narrow(directories: string[]): void {
    this.#needed = [...new Set(directories.map(realPath))];
  }

  /** Whether the user agrees to DIRECTORY. Asks once, for every directory that --trust did not name. */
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
  refusal(directory: string): DirectoryNotTrusted {
    const { addresses, count, harness, names, root } = this.#request;
    const command = [
      "workspace-kit start",
      ...addresses,
      ...names.map((name) => `--session ${name}`),
      ...(harness === undefined ? [] : [`--harness ${harness}`]),
      ...(count === 1 ? [] : [`--count ${count}`]),
      ...(root === undefined ? [] : [`--root ${quote(root)}`]),
      ...this.#needed.map((path) => `--trust ${quote(path)}`),
    ].join(" ");
    return new DirectoryNotTrusted(
      `${this.#harness} does not trust ${directory}. Ask the user whether to trust ` +
        `${this.#needed.join(", ")}, with any skills and plugins in there. Only if they agree, run ${command}`,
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
