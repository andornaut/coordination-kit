// Scratch game-coordinator trees for tests. Every fixture lives under a fresh temporary directory.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, onTestFinished } from "vitest";

import type { Clock } from "./clock.ts";
import { type GitRunner, systemGit } from "./git.ts";

/** The instant every `TEST_CLOCK` reading returns. */
export const TEST_NOW = "2026-11-25T12:00:00.000Z";
/** A fixed clock, so no test reads the real time. */
export const TEST_CLOCK: Clock = () => new Date(TEST_NOW);
/** A clock fixed at `iso`. */
export function clockAt(iso: string): Clock {
  return () => new Date(iso);
}
/** Git over an empty environment: no caller configuration, the default executable path. */
export const TEST_GIT: GitRunner = systemGit({});
/** The host name tests pass where decision text must not contain this machine's name. */
export const TEST_HOST = "fixture-host";
/** The context tests open stores with: the fixed clock and an empty environment. */
export const TEST_CONTEXT = { clock: TEST_CLOCK, env: {} } as const;

export const CLAUDE_TECH = "00000000-0000-4000-8000-000000000001";
export const CODEX_TECH = "00000000-0000-4000-8000-000000000002";
export const CLAUDE_COORDINATOR = "00000000-0000-4000-8000-000000000003";

export function coordinatorConfig(): Record<string, unknown> {
  return {
    apps: {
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
    schema: 2,
  };
}

export function registryInput(): Record<string, unknown> {
  return {
    harness: "claude",
    host: { nativeProjectId: "project-1", root: "." },
    operations: {
      "archies-dog-walks": { activation: { marker: "adopt-1" }, busOwner: "game-coordinator" },
    },
    roles: {
      "archies-dog-walks/tech": {
        activation: { marker: "tech-1" },
        branch: "claude-tech",
        conversations: { claude: CLAUDE_TECH, codex: CODEX_TECH },
        ownership: "active",
        phase: "active",
      },
      "game-coordinator": {
        conversations: { claude: CLAUDE_COORDINATOR },
        ownership: "active",
      },
    },
    schema: 1,
    transfers: [],
  };
}

interface Fixture {
  /** The game-coordinator root. */
  readonly root: string;
  readonly base: string;
}

function writeJson(path: string, value: unknown): void {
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
  writeJson(join(root, "coordination-kit.json"), coordinatorConfig());
  for (const game of ["archies-dog-walks", "chibis-way-home"]) {
    mkdirSync(join(base, game));
  }
  return { base, root };
}

export function writeFixtureJson(path: string, value: unknown): void {
  writeJson(path, value);
}
