// Scratch coordinator, kit and game checkouts with a registry for the tests of the work verbs and
// of what reads work items. Synthetic IDs only.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import type { Io } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { systemGit } from "../core/git.ts";
import { fileDirectory, scratchDirectory, TEST_CLOCK } from "../core/testFixtures.ts";
import { registerSessions, type SessionInput } from "../registry/testRegistry.ts";
import { StoreError } from "../store/types.ts";
import type { WorkContext } from "./context.ts";
import { type ItemRef, listProjects, projectNamed } from "./projects.ts";

export const GAME = "sample-game";
export const KIT = "sample-kit";
export const IDS = {
  art: "00000000-0000-4000-8000-0000000000a2",
  coordinator: "00000000-0000-4000-8000-0000000000a0",
  kit: "00000000-0000-4000-8000-0000000000a1",
  tech: "00000000-0000-4000-8000-0000000000a3",
} as const;
export const ADDRESSES = {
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
  readonly role?: string;
  readonly supersedes?: string | readonly string[];
  readonly related?: readonly string[];
  readonly decisions?: readonly string[];
  readonly approved?: string;
  /** The field `plan`, and the text of a Plan section. */
  readonly plan?: string;
  readonly planText?: string;
  readonly pr?: string;
  readonly review?: string;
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
    ...(options.plan === undefined ? [] : [`plan: ${options.plan}`]),
    ...(options.pr === undefined ? [] : [`pr: ${options.pr}`]),
    ...(options.review === undefined ? [] : [`review: ${options.review}`]),
    ...(options.role === undefined ? [] : [`role: ${options.role}`]),
    ...(options.related === undefined ? [] : [`related: [${options.related.join(", ")}]`]),
    ...(options.supersedes === undefined ? [] : [`supersedes: ${listField(options.supersedes)}`]),
    "---",
    "",
    "## Scope",
    "",
    "Fixture.",
    "",
    ...(options.planText === undefined ? [] : ["## Plan", "", options.planText, ""]),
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

/** Add SETTINGS to the kit in the configuration of ROOT. */
export function configureKit(root: string, settings: object): void {
  const file = join(root, "coordination-kit.json");
  const config = JSON.parse(readFileSync(file, "utf8"));
  Object.assign(config.projects[KIT], settings);
  writeFileSync(file, JSON.stringify(config));
}

interface FixtureFiles {
  readonly kit?: Record<string, string>;
  readonly game?: Record<string, string>;
  readonly coordinator?: Record<string, string>;
}

/** The folders of the repositories made for each set of files, which the fixtures of a test file copy. */
const templates = new Map<string, string>();

/** The folder of repositories without remotes, worktrees or absolute paths, so that a copy stands alone. */
function template(files: FixtureFiles): string {
  const key = JSON.stringify(files);
  const made = templates.get(key);
  if (made !== undefined) {
    return made;
  }
  const base = fileDirectory("work-live-template-");
  const root = join(base, "game-coordinator");
  const kit = join(base, KIT);
  const game = join(base, GAME);
  for (const repo of [root, kit, game]) {
    mkdirSync(repo);
    // Without the sample hooks, which are most of the files to copy.
    git(repo, "init", "-q", "--template=", "-b", "main");
  }
  commit(root, "Start the coordinator", {
    ".gitignore": "/.coordination-kit/\n",
    "coordination-kit.json": `${JSON.stringify({
      projects: {
        [GAME]: {
          defaultRole: "tech",
          name: "Sample",
          path: `../${GAME}`,
          roles: ["art", "tech"],
          short: "sample",
        },
        [KIT]: { path: `../${KIT}`, short: "kit" },
        "game-coordinator": { path: ".", short: "coord" },
      },
      schema: 4,
    })}\n`,
    ...prefixed(files.coordinator),
  });
  commit(kit, "Start the kit", { "README.md": "Kit\n", ...prefixed(files.kit) });
  commit(game, "Start the game", { "README.md": "Game\n", ...prefixed(files.game) });
  templates.set(key, base);
  return base;
}

/**
 * game-coordinator, one kit and one game. The kit is owned by `sample-kit`; the game by its art
 * and tech roles. Each checkout starts with the given work files on `main`. `change` edits the
 * sessions before the registry is written.
 */
export function liveFixture(
  files: FixtureFiles = {},
  change?: (sessions: SessionInput[]) => void,
): LiveFixture {
  const base = scratchDirectory("work-live-");
  cpSync(template(files), base, { recursive: true });
  const root = join(base, "game-coordinator");
  const sessions: SessionInput[] = [
    { address: ADDRESSES.art, conversation: IDS.art },
    { address: ADDRESSES.coordinator, conversation: IDS.coordinator },
    { address: ADDRESSES.kit, conversation: IDS.kit },
    { address: ADDRESSES.tech, conversation: IDS.tech },
  ];
  change?.(sessions);
  registerSessions(loadLayout(root), sessions);
  return { base, game: join(base, GAME), kit: join(base, KIT), root };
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
    // Not below /home, where macOS takes 0.1 s to find that a folder does not exist.
    HOME: "/nonexistent/fixture",
    PATH: process.env.PATH,
    ...(conversation === undefined ? {} : { CLAUDE_CODE_SESSION_ID: conversation }),
  };
  const git = systemGit(env);
  const layout = loadLayout(fixture.root);
  return { clock: TEST_CLOCK, cwd, env, git, layout, projects: listProjects(git, layout) };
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
      COORDINATION_KIT_WORKSPACE: fixture.root,
      HOME: "/nonexistent/fixture",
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

/** The item `id` of the project named `project` in `context`. */
export function itemOf(context: WorkContext, project: string, id: string): ItemRef {
  return { id, project: projectNamed(context.projects, project) };
}

export async function refusal(action: () => Promise<unknown>): Promise<string | null> {
  try {
    await action();
    return null;
  } catch (error) {
    return error instanceof StoreError ? error.code : String(error);
  }
}

/**
 * A linked worktree of `repo` on the new branch `candidate`. The primary checkout stays on its
 * default branch.
 */
export function candidateWorktree(fixture: ReturnType<typeof liveFixture>, repo: string): string {
  const path = join(fixture.base, `${basename(repo)}-candidate`);
  git(repo, "worktree", "add", "-q", "-b", "candidate", path);
  return path;
}

/** Give `repo` one remote whose HEAD ref names `branch` as the default branch. */
export function nameDefaultBranch(repo: string, branch: string): void {
  git(repo, "remote", "add", "origin", join(repo, "unused-remote"));
  git(repo, "update-ref", `refs/remotes/origin/${branch}`, "HEAD");
  git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`);
}

export function kitFixture(change?: (sessions: SessionInput[]) => void) {
  return liveFixture(
    {
      game: {
        "sg-0001": workFile("sg-0001", "Tech item", "approved", { role: "tech" }),
        "sg-0002": workFile("sg-0002", "Art item", "approved", { role: "art" }),
        "sg-0003": workFile("sg-0003", "Owned item", "approved", { role: "art" }),
      },
      kit: {
        "sk-0001": workFile("sk-0001", "Approved item", "approved"),
        "sk-0002": workFile("sk-0002", "Proposed item", "proposed"),
        "sk-0003": workFile("sk-0003", "Done item", "done"),
      },
    },
    change,
  );
}
