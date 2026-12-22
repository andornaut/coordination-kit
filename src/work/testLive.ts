// Scratch coordinator, kit and game checkouts with a registry for the work verb, graph and
// status tests. Synthetic IDs only.
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { Io } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { systemGit } from "../core/git.ts";
import { scratchDirectory, TEST_CLOCK } from "../core/testFixtures.ts";
import { registerSessions, type SessionInput } from "../registry/testRegistry.ts";
import { appNamed, type ItemRef, listApps } from "./apps.ts";
import type { WorkContext } from "./context.ts";

export const GAME = "sample-game";
export const KIT = "sample-kit";
export const IDS = {
  art: "00000000-0000-4000-8000-0000000000a2",
  coordinator: "00000000-0000-4000-8000-0000000000a0",
  kit: "00000000-0000-4000-8000-0000000000a1",
  tech: "00000000-0000-4000-8000-0000000000a3",
} as const;
export const CREWS = {
  art: `${GAME}/art`,
  coordinator: "game-coordinator",
  kit: KIT,
  tech: `${GAME}/tech`,
} as const;

let clock = Date.parse("2026-11-01T00:00:00Z");

function gitEnv(): NodeJS.ProcessEnv {
  const at = new Date(clock).toISOString();
  clock += 60_000;
  return {
    GIT_AUTHOR_DATE: at,
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_COMMITTER_DATE: at,
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    HOME: tmpdir(),
    PATH: process.env.PATH,
  };
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv() }).trim();
}

/** Write (or delete, for null) each file, then commit everything; returns the new SHA. */
export function commit(
  repo: string,
  message: string,
  files: Record<string, string | null>,
): string {
  for (const [path, text] of Object.entries(files)) {
    if (text === null) {
      rmSync(join(repo, path));
    } else {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "--allow-empty", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

interface WorkFileOptions {
  readonly owner?: string;
  readonly supersedes?: string | readonly string[];
  readonly related?: readonly string[];
  readonly decisions?: readonly string[];
  readonly approved?: string;
}

function listField(value: string | readonly string[]): string {
  return typeof value === "string" ? value : `[${value.join(", ")}]`;
}

export function workFile(
  id: string,
  title: string,
  status: string,
  options: WorkFileOptions = {},
): string {
  return [
    "---",
    `id: ${id}`,
    `title: ${title}`,
    `status: ${status}`,
    `approved: ${options.approved ?? "user, 2026-11-01"}`,
    ...(options.owner === undefined ? [] : [`crew: ${options.owner}`]),
    ...(options.related === undefined ? [] : [`related: [${options.related.join(", ")}]`]),
    ...(options.supersedes === undefined ? [] : [`supersedes: ${listField(options.supersedes)}`]),
    "---",
    "",
    "## Scope",
    "",
    "Fixture.",
    "",
    "## Decisions",
    "",
    ...(options.decisions ?? ["None yet."]),
    "",
  ].join("\n");
}

interface LiveFixture {
  readonly base: string;
  readonly root: string;
  readonly kit: string;
  readonly game: string;
}

/**
 * game-coordinator, one kit and one game. The kit is owned by `sample-kit`; the game by its art
 * and tech crews. Each checkout starts with the given work files on `main`. `change` edits the
 * sessions before the registry is written.
 */
export function liveFixture(
  files: {
    readonly kit?: Record<string, string>;
    readonly game?: Record<string, string>;
    readonly coordinator?: Record<string, string>;
  } = {},
  change?: (sessions: SessionInput[]) => void,
): LiveFixture {
  const base = scratchDirectory("work-live-");
  const root = join(base, "game-coordinator");
  const kit = join(base, KIT);
  const game = join(base, GAME);
  for (const repo of [root, kit, game]) {
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
  }
  commit(root, "Start the coordinator", {
    ".gitignore": "/.coordination-kit/\n",
    "coordination-kit.json": `${JSON.stringify({
      apps: {
        [GAME]: {
          crews: ["art", "tech"],
          defaultCrew: "tech",
          name: "Sample",
          path: `../${GAME}`,
          short: "sample",
        },
        [KIT]: { path: `../${KIT}`, short: "kit" },
        "game-coordinator": { path: ".", short: "coord" },
      },
      schema: 3,
    })}\n`,
    ...prefixed(files.coordinator),
  });
  commit(kit, "Start the kit", { "README.md": "Kit\n", ...prefixed(files.kit) });
  commit(game, "Start the game", { "README.md": "Game\n", ...prefixed(files.game) });
  const sessions: SessionInput[] = [
    { conversation: IDS.art, crew: CREWS.art },
    { conversation: IDS.coordinator, crew: CREWS.coordinator },
    { conversation: IDS.kit, crew: CREWS.kit },
    { conversation: IDS.tech, crew: CREWS.tech },
  ];
  change?.(sessions);
  registerSessions(loadLayout(root), sessions);
  return { base, game, kit, root };
}

function prefixed(files: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(
    Object.entries(files ?? {}).map(([id, text]) => [`docs/work/${id}.md`, text]),
  );
}

/**
 * A work context at the fixture's root whose caller is the session `conversation`, or the operator
 * when omitted, working in `cwd` (the root by default).
 */
export function live(fixture: LiveFixture, conversation?: string, cwd = fixture.root): WorkContext {
  const env: NodeJS.ProcessEnv = {
    HOME: "/home/fixture",
    PATH: process.env.PATH,
    ...(conversation === undefined ? {} : { CLAUDE_CODE_SESSION_ID: conversation }),
  };
  const git = systemGit(env);
  const layout = loadLayout(fixture.root);
  return { apps: listApps(git, layout), clock: TEST_CLOCK, cwd, env, git, layout };
}

/** An Io for `main` with the coordinator in the environment. */
export function liveIo(
  fixture: LiveFixture,
  cwd: string,
  conversation?: string,
): Io & { output: () => { out: string; err: string } } {
  let out = "";
  let err = "";
  return {
    cwd,
    env: {
      COORDINATION_KIT_ROOT: fixture.root,
      HOME: "/home/fixture",
      PATH: process.env.PATH,
      ...(conversation === undefined ? {} : { CLAUDE_CODE_SESSION_ID: conversation }),
    },
    err: (text) => {
      err += text;
    },
    out: (text) => {
      out += text;
    },
    output: () => ({ err, out }),
  };
}

/** The item `id` of the app named `app` in `context`. */
export function itemOf(context: WorkContext, app: string, id: string): ItemRef {
  return { app: appNamed(context.apps, app), id };
}
