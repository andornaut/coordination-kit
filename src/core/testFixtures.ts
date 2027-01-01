// Scratch game-coordinator trees for tests. Every fixture lives under a fresh temporary directory.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, onTestFinished } from "vitest";

import type { Clock } from "./clock.ts";

/** The instant every `TEST_CLOCK` reading returns. */
export const TEST_NOW = "2026-11-25T12:00:00.000Z";
/** A fixed clock, so no test reads the real time. */
export const TEST_CLOCK: Clock = () => new Date(TEST_NOW);
/** A clock fixed at `iso`. */
export function clockAt(iso: string): Clock {
  return () => new Date(iso);
}
/** The host name tests pass where decision text must not contain this machine's name. */
export const TEST_HOST = "fixture-host";
/** The context tests open stores with: the fixed clock and an empty environment. */
export const TEST_CONTEXT = { clock: TEST_CLOCK, env: {} } as const;

export const CLAUDE_TECH = "00000000-0000-4000-8000-000000000001";
export const CODEX_TECH = "00000000-0000-4000-8000-000000000002";
export const CLAUDE_COORDINATOR = "00000000-0000-4000-8000-000000000003";

export function coordinatorConfig(): Record<string, unknown> {
  return {
    projects: {
      "archies-dog-walks": {
        defaultRole: "tech",
        name: "Archie",
        path: "../archies-dog-walks",
        roles: ["art", "gameplay", "tech"],
        short: "archie",
      },
      "art-kit": { path: "../art-kit", short: "art-kit" },
      "chibis-way-home": {
        defaultRole: "tech",
        name: "Chibi",
        path: "../chibis-way-home",
        roles: ["art", "gameplay", "tech"],
        short: "chibi",
      },
      "delivery-kit": { path: "../delivery-kit", short: "delivery" },
      "game-coordinator": { path: ".", short: "coord" },
      "game-kit": { path: "../game-kit" },
    },
    schema: 4,
  };
}

interface Fixture {
  /** The game-coordinator root. */
  readonly root: string;
  readonly base: string;
}

export function writeFixtureJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

// Directories made outside a test (in a hook or at collection), removed after the file's tests.
const unfinished: string[] = [];
afterAll(() => {
  for (const directory of unfinished.splice(0)) {
    remove(directory);
  }
});

function remove(directory: string): void {
  rmSync(directory, { force: true, maxRetries: 3, recursive: true });
}

/** A fresh temporary directory, removed after the file's tests. */
export function fileDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  unfinished.push(directory);
  return directory;
}

/**
 * A fresh temporary directory, removed when the current test finishes or, when made outside a
 * test, after the file's tests.
 */
export function scratchDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  try {
    onTestFinished(() => remove(directory));
  } catch {
    unfinished.push(directory);
  }
  return directory;
}

/** A scratch tree: base/game-coordinator with coordination-kit.json and base/<game> per game. */
export function makeFixture(): Fixture {
  const base = scratchDirectory("coordination-kit-");
  const root = join(base, "game-coordinator");
  mkdirSync(root);
  execFileSync("git", ["init", "-q", "--initial-branch=main"], { cwd: root });
  writeFileSync(join(root, ".gitignore"), "/.coordination-kit/\n");
  writeFixtureJson(join(root, "coordination-kit.json"), coordinatorConfig());
  for (const game of ["archies-dog-walks", "chibis-way-home"]) {
    mkdirSync(join(base, game));
  }
  return { base, root };
}

/**
 * Make CONFIG the user's configuration until the current test finishes, and return its file. The
 * home folder is then one that holds no fixture and is in no parent of one.
 */
export function writeUserConfig(config: object): string {
  const directory = join(process.env.XDG_CONFIG_HOME!, "coordination-kit");
  const home = process.env.HOME;
  mkdirSync(directory, { recursive: true });
  process.env.HOME = "/nonexistent";
  onTestFinished(() => {
    remove(directory);
    process.env.HOME = home;
  });
  const file = join(directory, "config.json");
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  return file;
}
