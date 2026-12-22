// Scratch workspace for every contract case: a game-coordinator root, one or more game
// checkouts, scratch HOME and XDG state, and fake external tools on PATH.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const KIT_ROOT = join(HERE, "..", "..", "..");
const FAKE_TOOLS = ["claude", "docker", "gh", "git"] as const;

export type Harness = "claude" | "codex" | "mistral";

/** A session a case registers; its name defaults to the crew's base name. */
export interface SessionInput {
  crew: string;
  conversation: string;
  harness: Harness;
  name?: string;
}

export interface SessionRecord {
  name: string;
  crew: string;
  harness: Harness;
  conversation: string;
  joinedAt: string;
  [key: string]: unknown;
}

export interface Registry {
  schema: 2;
  revision: number;
  updatedAt: string;
  sessions: SessionRecord[];
}

export interface GameOptions {
  /** Key in game-coordinator `coordination-kit.json`; the checkout is created beside game-coordinator. */
  game?: string;
}

export class Workspace {
  readonly root: string;
  readonly home: string;
  readonly xdgState: string;
  readonly coordinator: string;
  readonly fakeBin: string;
  readonly game: string;
  readonly repo: string;
  readonly state: string;
  /** Extra environment for every CLI invocation (adapter overrides such as CODEX_CONTROL_SOCKET). */
  env: Record<string, string> = {};

  constructor(options: GameOptions = {}) {
    // Short paths keep Unix socket names under the 108-byte limit.
    this.root = mkdtempSync(join(tmpdir(), "dk-"));
    this.home = join(this.root, "home");
    this.xdgState = join(this.home, ".local", "state");
    this.coordinator = join(this.root, "game-coordinator");
    this.fakeBin = join(this.root, "fakes", "bin");
    this.game = options.game ?? "fixture-game";
    this.repo = join(this.root, this.game);
    this.state = join(this.coordinator, ".delivery-kit", "apps", this.game, "bus");
    for (const path of [this.xdgState, this.fakeBin, this.repo, this.state])
      mkdirSync(path, { recursive: true });
    this.installFakes();
    this.writeCoordinator();
    this.writeDeliveryControl();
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
      schema: 3,
      apps: {
        [this.game]: {
          name: "Fixture",
          short: "fixture",
          path: `../${this.game}`,
          crews: ["art", "gameplay", "tech"],
          defaultCrew: "tech",
        },
        "game-coordinator": { path: ".", short: "coord" },
        "art-kit": { path: "../art-kit" },
        "delivery-kit": { path: "../delivery-kit", short: "delivery" },
        "game-kit": { path: "../game-kit" },
      },
    });
  }

  /** Update game-coordinator `coordination-kit.json` fields (for example `apps`). */
  updateCoordinatorConfig(change: Record<string, unknown>): void {
    const path = join(this.coordinator, "coordination-kit.json");
    writeJson(path, { ...JSON.parse(readFileSync(path, "utf8")), ...change });
  }

  coordinatorConfig(): Record<string, unknown> {
    return JSON.parse(readFileSync(join(this.coordinator, "coordination-kit.json"), "utf8"));
  }

  /**
   * Write .coordination-kit/registry.json with `sessions`, in joining order. A session is named
   * after its crew's base (the app ID, or SHORT-CREW for an app with several crews) unless it names
   * itself. A crew without an app prefix is configured as a single-crew app at the workspace root.
   */
  writeSessions(sessions: readonly SessionInput[]): void {
    const config = this.coordinatorConfig();
    const apps = { ...(config.apps as Record<string, { path?: string; short?: string }>) };
    for (const { crew } of sessions) {
      if (!crew.includes("/") && !Object.hasOwn(apps, crew)) apps[crew] = { path: "." };
    }
    writeJson(join(this.coordinator, "coordination-kit.json"), { ...config, apps });
    const records = sessions.map(({ name, ...session }) => {
      const [app, crew] = session.crew.split("/") as [string, string | undefined];
      const base = crew === undefined ? app : `${apps[app]?.short ?? app}-${crew}`;
      return { ...session, joinedAt: "2026-11-04T03:00:00.000Z", name: name ?? base };
    });
    this.writeRegistry({
      revision: 1,
      schema: 2,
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

  /** delivery-kit's control record, which coordination commands must leave unchanged. */
  private writeDeliveryControl(): void {
    const updatedAt = "2026-11-09T20:00:00.000Z";
    this.write(
      "delivery-control.json",
      JSON.stringify({
        schema: 1,
        revision: 1,
        desired: {
          state: "enabled",
          reason: "fixture adoption",
          requester: "game-coordinator",
          updatedAt,
          revision: 1,
        },
        observed: null,
        activities: {},
      }),
    );
  }

  /** Base environment: scratch HOME and XDG state, fakes first on PATH. */
  baseEnv(): Record<string, string> {
    const env: Record<string, string> = {
      PATH: `${this.fakeBin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
      HOME: this.home,
      XDG_STATE_HOME: this.xdgState,
      LANG: "C.UTF-8",
      NODE_OPTIONS: "--no-experimental-sqlite",
    };
    return { ...env, ...this.env };
  }

  // State helpers. Paths are relative to the game's bus state directory.
  path(...parts: string[]): string {
    return join(this.state, ...parts);
  }

  read(...parts: string[]): string {
    return readFileSync(this.path(...parts), "utf8");
  }

  exists(...parts: string[]): boolean {
    return existsSync(this.path(...parts));
  }

  write(name: string, content: string): void {
    mkdirSync(dirname(this.path(name)), { recursive: true });
    writeFileSync(this.path(name), content);
  }

  cleanup(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}
