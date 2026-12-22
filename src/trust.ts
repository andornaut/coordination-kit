// Whether a harness may trust a directory. Only the user decides that: with --trust on the command line,
// or at the terminal that start runs in.
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline/promises";

import { UsageError } from "./command-line.ts";
import { quote } from "./session-plan.ts";
import type { Ports, Request } from "./types.ts";

/** The harness does not trust a directory, and the user has not agreed to it. */
export class DirectoryNotTrusted extends Error {}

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

export class Trust {
  readonly #ask: Ports["ask"];
  readonly #request: Request;
  readonly #named: Set<string>;
  readonly #answers = new Map<string, Promise<boolean>>();
  #last: Promise<unknown> = Promise.resolve();

  /** NEEDED are the directories that the selected sessions could ask about. */
  constructor(ask: Ports["ask"], request: Request, needed: string[]) {
    this.#ask = ask;
    this.#request = request;
    const known = new Set(needed.map(realPath));
    this.#named = new Set(request.trust.map(realPath));
    for (const directory of this.#named) {
      if (!known.has(directory)) {
        throw new UsageError(`--trust ${directory}: no selected session needs it`, "start");
      }
    }
  }

  /** Whether the user agrees that the harness trusts DIRECTORY. Asks once for each directory. */
  allows(directory: string): Promise<boolean> {
    const path = realPath(directory);
    const known = this.#answers.get(path);
    if (known) {
      return known;
    }
    const answer = this.#named.has(path) ? Promise.resolve(true) : this.#question(path);
    this.#answers.set(path, answer);
    return answer;
  }

  /** The error for DIRECTORY, with the command that states the user's agreement. */
  refusal(directory: string): DirectoryNotTrusted {
    const { count, crews, harness, root, trust } = this.#request;
    const command = [
      "workspace-kit start",
      ...crews,
      `--harness ${harness}`,
      ...(count === 1 ? [] : [`--count ${count}`]),
      ...(root === undefined ? [] : [`--root ${quote(root)}`]),
      ...[...trust, realPath(directory)].map((path) => `--trust ${quote(path)}`),
    ].join(" ");
    return new DirectoryNotTrusted(
      `${harness} does not trust ${directory}. Ask the user whether to trust it, and only if ` +
        `they agree run ${command}`,
    );
  }

  #question(path: string): Promise<boolean> {
    const ask = this.#ask;
    if (!ask) {
      return Promise.resolve(false);
    }
    // Sessions start at the same time, and the terminal takes one question at a time.
    const answer = this.#last.then(async () =>
      /^y(?:es)?$/i.test((await ask(`Trust ${path} for ${this.#request.harness}? [y/N] `)).trim()),
    );
    this.#last = answer.catch(() => {});
    return answer;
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
