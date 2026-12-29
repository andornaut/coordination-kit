// Scratch workspace for every contract case: a game-coordinator root, one or more game
// checkouts, scratch HOME and fake external tools on PATH.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const KIT_ROOT = join(HERE, "..", "..", "..");
const FAKE_TOOLS = ["claude", "docker", "gh", "git"] as const;

export type Harness = "claude" | "codex" | "vibe";

/** A session a case registers; its name defaults to the role's base name. */
export interface SessionInput {
  address: string;
  conversation: string;
  harness: Harness;
  name?: string;
}

export interface SessionRecord {
  name: string;
  address: string;
  harness: Harness;
  conversation: string;
  joinedAt: string;
  [key: string]: unknown;
}

export interface Registry {
  schema: 3;
  revision: number;
  updatedAt: string;
  sessions: SessionRecord[];
}

export class Workspace {
  readonly root: string;
  readonly home: string;
  readonly coordinator: string;
  readonly fakeBin: string;
  /**
   * Key in game-coordinator `coordination-kit.json`; the checkout is created beside
   * game-coordinator.
   */
  readonly game = "fixture-game";
  readonly repo: string;
  /**
   * Extra environment for every CLI invocation (adapter overrides such as CODEX_CONTROL_SOCKET).
   */
  env: Record<string, string> = {};

  constructor() {
    // Short paths keep Unix socket names under the limit: 108 bytes on Linux, 104 on macOS.
    this.root = mkdtempSync(join(tmpdir(), "dk-"));
    this.home = join(this.root, "home");
    this.coordinator = join(this.root, "game-coordinator");
    this.fakeBin = join(this.root, "fakes", "bin");
    this.repo = join(this.root, this.game);
    for (const path of [this.home, this.fakeBin, this.repo]) mkdirSync(path, { recursive: true });
    this.installFakes();
    this.writeCoordinator();
  }

  private installFakes(): void {
    const script = join(HERE, "fake-tool.mjs");
    for (const tool of FAKE_TOOLS) {
      const path = join(this.fakeBin, tool);
      writeFileSync(path, `#!/bin/sh\nexec '${process.execPath}' '${script}' ${tool} "$@"\n`);
      chmodSync(path, 0o755);
    }
  }

  private writeCoordinator(): void {
    execFileSync("git", ["init", "--quiet", this.coordinator], {
      env: { HOME: this.home, PATH: process.env.PATH },
    });
    writeFileSync(join(this.coordinator, ".gitignore"), "/.*-kit/\n");
    writeJson(join(this.coordinator, "coordination-kit.json"), {
      schema: 4,
      projects: {
        [this.game]: {
          name: "Fixture",
          short: "fixture",
          path: `../${this.game}`,
          roles: ["art", "gameplay", "tech"],
          defaultRole: "tech",
        },
        "game-coordinator": { path: ".", short: "coord" },
        "art-kit": { path: "../art-kit" },
        "delivery-kit": { path: "../delivery-kit", short: "delivery" },
        "game-kit": { path: "../game-kit" },
      },
    });
  }

  /** Update game-coordinator `coordination-kit.json` fields (for example `projects`). */
  updateCoordinatorConfig(change: Record<string, unknown>): void {
    const path = join(this.coordinator, "coordination-kit.json");
    writeJson(path, { ...JSON.parse(readFileSync(path, "utf8")), ...change });
  }

  coordinatorConfig(): Record<string, unknown> {
    return JSON.parse(readFileSync(join(this.coordinator, "coordination-kit.json"), "utf8"));
  }

  /**
   * Write .coordination-kit/registry.json with `sessions`, in joining order. A session is named
   * after its role's base (the project ID, or SHORT-ROLE for a project with several roles) unless
   * it names itself. A role without a project prefix is configured as a single-role project at the
   * workspace root.
   */
  writeSessions(sessions: readonly SessionInput[]): void {
    const config = this.coordinatorConfig();
    const projects = { ...(config.projects as Record<string, { path?: string; short?: string }>) };
    for (const { address } of sessions) {
      if (!address.includes("/") && !Object.hasOwn(projects, address))
        projects[address] = { path: "." };
    }
    writeJson(join(this.coordinator, "coordination-kit.json"), { ...config, projects });
    const records = sessions.map(({ name, ...session }) => {
      const [project, address] = session.address.split("/") as [string, string | undefined];
      const base =
        address === undefined ? project : `${projects[project]?.short ?? project}-${address}`;
      return { ...session, joinedAt: "2026-11-04T03:00:00.000Z", name: name ?? base };
    });
    this.writeRegistry({
      revision: 1,
      schema: 3,
      sessions: records,
      updatedAt: "2026-11-04T03:00:00.000Z",
    });
  }

  writeRegistry(registry: Registry): void {
    writeJson(join(this.coordinator, ".coordination-kit", "registry.json"), registry);
  }

  registry(): Registry {
    return JSON.parse(
      readFileSync(join(this.coordinator, ".coordination-kit", "registry.json"), "utf8"),
    );
  }

  /** Base environment: scratch HOME, fakes first on PATH. */
  baseEnv(): Record<string, string> {
    const env: Record<string, string> = {
      PATH: `${this.fakeBin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
      HOME: this.home,
      COORDINATION_KIT_SERVICE_SOCKET: join(this.home, "s.sock"),
      LANG: "C.UTF-8",
      NODE_OPTIONS: "--no-experimental-sqlite",
    };
    return { ...env, ...this.env };
  }

  cleanup(): void {
    // A process that the test ended can still write its last file there.
    rmSync(this.root, { recursive: true, force: true, maxRetries: 5 });
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}
