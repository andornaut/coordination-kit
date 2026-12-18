import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import { main } from "../cli.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { type GitRunner, systemGit } from "../core/git.ts";
import {
  CLAUDE_COORDINATOR,
  CLAUDE_TECH,
  CODEX_TECH,
  TEST_CLOCK,
  TEST_CONTEXT,
} from "../core/testFixtures.ts";
import { createRegistry, type Registry, updateRegistry } from "../registry/index.ts";
import { Store } from "../store/db.ts";
import { openQuestion, setHold } from "../store/decisions/questions.ts";
import { sendMessage } from "../store/messages/messages.ts";
import { appendImportedRequest, type ImportedRequest } from "../store/testStore.ts";
import { StoreError } from "../store/types.ts";
import { recordEvidence } from "../store/work-records/work.ts";
import type { ShipmentPath } from "../workfiles/files.ts";
import {
  collectInventory,
  collectStatus,
  type StatusReport,
  StatusUsageError,
  type WorkInventory,
} from "./collect.ts";
import { storeUnavailableReason } from "./sources.ts";

type StatusOptions = Parameters<typeof collectStatus>[2];

const GAME = "sample-game";
const KIT = "sample-kit";
const TECH_ROLE = `${GAME}/tech`;
const UNREAD = "00000000-0000-4000-8000-000000000970";
const AT = "2026-10-01T00:00:00.000Z";
function request(
  id: string,
  owner: string,
  fields: Partial<ImportedRequest> = {},
): ImportedRequest {
  return {
    id,
    kind: "request",
    owner,
    question: null,
    reason: null,
    requiredOwner: null,
    source: { origin: "owner-attested", reference: "fixture:approved-work" },
    state: "open",
    summary: `Fixture ${id}`,
    updatedAt: AT,
    work: [],
    ...fields,
  };
}

const ALL: StatusOptions = { address: null, audit: false, since: null, states: [] };

let clock = Date.parse("2026-11-01T00:00:00Z");

function gitEnv(): NodeJS.ProcessEnv {
  const at = new Date(clock).toISOString();
  clock += 3_600_000;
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

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv() }).trim();
}

/** Write (or delete, for null) each file, then commit everything; returns the new SHA. */
function commit(repo: string, message: string, files: Record<string, string | null>): string {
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

function work(
  id: string,
  title: string,
  status: string,
  extra: {
    approved?: string;
    design?: string;
    owner?: string;
    shipment?: ShipmentPath;
    supersedes?: string;
  } = {},
): string {
  return [
    "---",
    `id: ${id}`,
    `title: ${title}`,
    `status: ${status}`,
    `approved: ${extra.approved ?? "fixture, 2026-11-01"}`,
    `design: ${extra.design ?? "tech"}`,
    ...(extra.owner === undefined ? [] : [`owner: ${extra.owner}`]),
    ...(extra.supersedes === undefined ? [] : [`supersedes: ${extra.supersedes}`]),
    ...(extra.shipment === undefined ? [] : [`shipment: ${extra.shipment}`]),
    "---",
    "",
    "## Scope",
    "",
    "Fixture.",
    "",
  ].join("\n");
}

function initRepo(path: string): void {
  mkdirSync(path, { recursive: true });
  git(path, "init", "-q", "-b", "main");
}

interface Fixture {
  readonly base: string;
  readonly root: string;
  readonly game: string;
  readonly sha: Record<string, string>;
}

async function buildFixture(gameDirectory = GAME): Promise<Fixture> {
  const base = mkdtempSync(join(tmpdir(), "status-fixture-"));
  const root = join(base, "game-coordinator");
  const game = join(base, gameDirectory);
  const kit = join(base, KIT);
  const sha: Record<string, string> = {};

  initRepo(root);
  writeFileSync(
    join(root, "coordination-kit.json"),
    `${JSON.stringify({
      apps: {
        [GAME]: {
          defaultRole: "tech",
          name: "Sample",
          path: `../${gameDirectory}`,
          roles: ["art", "gameplay", "tech"],
        },
        "game-coordinator": { path: "." },
        [KIT]: { path: `../${KIT}` },
      },
      schema: 2,
    })}\n`,
  );
  writeFileSync(join(root, ".gitignore"), "/.coordination-kit/\n");
  commit(root, "Start the coordinator", {});

  initRepo(game);
  commit(game, "Start the game", { ".gitignore": ".worktrees/\n", "README.md": "Game\n" });
  sha.approve = commit(game, "Approve sg-0001 to sg-0010", {
    "docs/work/pending-sidecars.md": work("pending-sidecars", "Load the sidecars", "approved"),
    "docs/work/sg-0001.md": work("sg-0001", "Approved and untouched", "approved"),
    "docs/work/sg-0002.md": work("sg-0002", "Proposed by the user", "proposed", {
      approved: "user, 2026-11-01, requested",
    }),
    "docs/work/sg-0003.md": work("sg-0003", "Declined change", "declined"),
    "docs/work/sg-0004.md": work("sg-0004", "Cancelled change", "cancelled"),
    "docs/work/sg-0005.md": work("sg-0005", "Original decision", "approved"),
    "docs/work/sg-0006.md": work("sg-0006", "Replacement decision", "approved", {
      supersedes: "sg-0005",
    }),
    "docs/work/sg-0007.md": work("sg-0007", "Landed only", "approved"),
    "docs/work/sg-0008.md": work("sg-0008", "Delivered and accepted", "approved", {
      approved: "user, 2026-11-01, fixture",
    }),
    "docs/work/sg-0009.md": work("sg-0009", "Deployed before acceptance", "approved"),
    "docs/work/sg-0010.md": work("sg-0010", "Polish the menu", "approved"),
    "docs/work/sg-0012.md": work("sg-0012", "Blocked on art", "approved", { design: "art" }),
    "docs/work/sg-0013.md": work("sg-0013", "Done before the cutoff", "approved"),
    "docs/work/sg-0014.md": work("sg-0014", "Done after the cutoff", "approved"),
    "docs/work/sg-0015.md": work("sg-0015", "Cited by a later commit", "approved"),
    "docs/work/sg-0016.md": work("sg-0016", "Deployed by recorded evidence", "approved"),
    "package.json": "{}\n",
  });
  sha.sg8 = commit(game, "Build the delivered thing", {
    "docs/work/sg-0008.md": work("sg-0008", "Delivered and accepted", "done", {
      approved: "user, 2026-11-01, fixture",
    }),
    "src/b.ts": "b\n",
  });
  sha.sg9 = commit(game, "Wire sg-0009", { "src/c.ts": "c\n" });
  sha.sg15 = commit(game, "Wire sg-0015", { "src/f.ts": "f\n" });
  sha.sg7 = commit(game, "Add the sg-0007 feature", { "src/a.ts": "a\n" });
  sha.sg10 = commit(game, "Polish the menu", { "src/d.ts": "d\n" });
  sha.sg11 = commit(game, "Load enemy data from the sidecars map", {
    "docs/work/pending-sidecars.md": `${work("pending-sidecars", "Load the sidecars", "approved")}Notes.\n`,
    "src/e.ts": "e\n",
  });
  git(game, "mv", "docs/work/pending-sidecars.md", "docs/work/sg-0011.md");
  writeFileSync(
    join(game, "docs/work/sg-0011.md"),
    `${work("sg-0011", "Load the sidecars", "approved")}Notes.\n`,
  );
  sha.number = commit(game, "Number the sidecars work item as sg-0011", {});
  sha.sg13 = commit(game, "Mark sg-0013 done", {
    "docs/work/sg-0013.md": work("sg-0013", "Done before the cutoff", "done"),
  });
  sha.sg14 = commit(game, "Mark the late item done", {
    "docs/work/sg-0014.md": work("sg-0014", "Done after the cutoff", "done"),
  });
  git(game, "update-ref", "refs/remotes/origin/main", sha.sg7);
  git(game, "worktree", "add", "-q", "-b", "tech", ".worktrees/tech", "main");

  initRepo(kit);
  commit(kit, "Start the kit", { "README.md": "Kit\n" });
  commit(kit, "Approve sk-0001 to sk-0003", {
    "docs/work/sk-0001.md": work("sk-0001", "Add the parser", "approved"),
    "docs/work/sk-0002.md": work("sk-0002", "Add the logger", "approved"),
    "docs/work/sk-0003.md": work("sk-0003", "Add the printer", "approved"),
  });
  sha.sk1 = commit(kit, "Add the parser (sk-0001)", {
    "docs/work/sk-0001.md": work("sk-0001", "Add the parser", "done"),
    "src/p.ts": "p\n",
  });
  sha.sk3 = commit(kit, "Add the printer (sk-0003)", { "src/q.ts": "q\n" });
  git(kit, "tag", "v1.0.0");
  sha.sk2 = commit(kit, "Add the logger (sk-0002)", { "src/r.ts": "r\n" });
  git(kit, "tag", "draft");
  git(kit, "update-ref", "refs/remotes/origin/main", sha.sk2);

  const layout = loadLayout(root);
  createRegistry(TEST_CLOCK, layout, {
    harness: "claude",
    host: { nativeProjectId: "project-1", root: "." },
    operations: {},
    roles: {
      "game-coordinator": {
        conversations: { claude: CLAUDE_COORDINATOR },
        ownership: "active",
      },
      [`${GAME}/art`]: {
        conversations: { codex: CODEX_TECH },
        ownership: "active",
      },
      [`${GAME}/tech`]: {
        conversations: { claude: CLAUDE_TECH },
        ownership: "active",
      },
      [KIT]: { conversations: {}, ownership: "active" },
    },
    schema: 1,
    transfers: [],
  } as unknown as Omit<Registry, "revision" | "updatedAt">);

  const store = Store.forLayout(TEST_CONTEXT, layout);
  const importer = { nativeId: null, role: "game-coordinator" };
  const tech = { nativeId: CLAUDE_TECH, role: TECH_ROLE };
  const sg16 = { id: "sg-0016", repository: GAME };
  recordEvidence(store, tech, { ref: sg16, sha: sha.sg9, stage: "merged" });
  recordEvidence(store, tech, { ref: sg16, sha: sha.sg15, stage: "deployed" });
  appendImportedRequest(
    store,
    importer,
    request("request-sg6", TECH_ROLE, { question: "pending", work: ["sg-0006"] }),
  );
  appendImportedRequest(
    store,
    importer,
    request("request-sg12", TECH_ROLE, {
      reason: "Waiting on the sidecar art",
      requiredOwner: `${GAME}/art`,
      state: "blocked",
      work: ["sg-0012"],
    }),
  );
  appendImportedRequest(
    store,
    importer,
    request("request-new", TECH_ROLE, {
      source: { origin: "owner-attested", reference: "user, fixture request" },
    }),
  );
  appendImportedRequest(store, importer, request("request-closed", TECH_ROLE));
  appendImportedRequest(
    store,
    importer,
    request("legacy-unmatched", "retired-role", { work: ["missing-0001"] }),
  );
  store.transaction(() =>
    store.append({
      actor: { nativeId: CLAUDE_TECH, role: TECH_ROLE },
      key: "request.closed:request-closed",
      kind: "request.closed",
      payload: { id: "request-closed", reason: "Carried by sg-0001", work: "sg-0001" },
    }),
  );
  openQuestion(
    store,
    { nativeId: CODEX_TECH, role: TECH_ROLE },
    {
      codex: { dependsOn: [{ id: "sg-0001", repository: GAME }], thread: CODEX_TECH },
      id: "exact-question",
      options: [{ label: "First", description: "First candidate." }, { label: "Second" }],
      title: "Choose a revision",
      work: "sg-0001",
    },
  );
  sendMessage(store, importer, {
    body: "Unread status fixture.",
    id: UNREAD,
    to: TECH_ROLE,
  });
  setHold(
    store,
    { nativeId: CLAUDE_TECH, role: TECH_ROLE },
    {
      id: "exact-hold",
      reason: "Waiting for a check",
      scope: "role",
    },
  );
  store.close();
  return { base, game, root, sha };
}

/** Every path under `directory` with its type, mode, size, mtime and content digest. */
function fingerprint(directory: string): string[] {
  const rows: string[] = [];
  const walk = (path: string) => {
    for (const name of readdirSync(path).sort()) {
      const full = join(path, name);
      const stat = lstatSync(full);
      if (stat.isDirectory()) {
        rows.push(`d ${full} ${stat.mode} ${stat.mtimeMs}`);
        walk(full);
      } else if (stat.isSymbolicLink()) {
        rows.push(`l ${full} ${readlinkSync(full)}`);
      } else {
        const digest = createHash("sha256").update(readFileSync(full)).digest("hex");
        rows.push(`f ${full} ${stat.mode} ${stat.size} ${stat.mtimeMs} ${digest}`);
      }
    }
  };
  walk(directory);
  return rows;
}

function countingGit(calls: { cwd: string; command: string }[]): GitRunner {
  const real = systemGit({});
  return (cwd, args) => {
    calls.push({ command: args[0] ?? "", cwd });
    return real(cwd, args);
  };
}

function run(fixture: Fixture, options: Partial<StatusOptions> = {}): StatusReport {
  return collectStatus({ git: systemGit({}), io: { env: {} } }, fixture.root, {
    ...ALL,
    ...options,
  });
}

/** Every item, open and closed, with its full store record. */
function all(fixture: Pick<Fixture, "root">, address: string | null = null): WorkInventory {
  return collectInventory({ git: systemGit({}), io: { env: {} } }, fixture.root, address);
}

function item<T extends { readonly id: string }>(
  report: { readonly items: readonly T[] },
  id: string,
): T {
  const found = report.items.find((entry) => entry.id === id);
  if (found === undefined) {
    throw new Error(`no item ${id}`);
  }
  return found;
}

async function cli(fixture: Fixture, ...args: string[]) {
  let out = "";
  let err = "";
  const code = await main(
    { cwd: "/nonexistent", env: {}, err: (text) => (err += text), out: (text) => (out += text) },
    ["--root", fixture.root, "status", ...args],
  );
  return { code, err, out };
}

describe("status", () => {
  let fixture: Fixture;
  let report: WorkInventory;

  beforeAll(async () => {
    fixture = await buildFixture();
    report = all(fixture);
  });

  it("reports each configured app once with its roles and main revisions", () => {
    expect(report.apps.map(({ app, roles, status }) => ({ app, roles, status }))).toEqual([
      { app: "game-coordinator", roles: ["game-coordinator"], status: "available" },
      {
        app: GAME,
        roles: [`${GAME}/art`, `${GAME}/gameplay`, `${GAME}/tech`],
        status: "available",
      },
      { app: KIT, roles: [KIT], status: "available" },
    ]);
    expect(report.apps.find(({ app }) => app === GAME)).toMatchObject({
      main: fixture.sha.sg14,
      originMain: fixture.sha.sg7,
      path: fixture.game,
    });
    expect(report).toMatchObject({ root: fixture.root, store: { status: "available" } });
  });

  it("reports an unavailable checkout under its configured ID", async () => {
    const missing = await buildFixture("different-checkout-name");
    renameSync(missing.game, join(missing.base, "moved-checkout"));

    const result = await cli(missing, GAME);

    expect(result).toMatchObject({
      code: EXIT_INVALID,
      err: "coordination-kit: status-incomplete\n",
    });
    expect(JSON.parse(result.out).apps).toMatchObject([
      { app: GAME, path: missing.game, status: "unavailable" },
    ]);
  });

  it("reads configured apps whether or not their roles are registered", async () => {
    const unregistered = await buildFixture();
    updateRegistry(TEST_CLOCK, loadLayout(unregistered.root), 1, (draft) => {
      delete draft.roles[`${GAME}/art`];
      delete draft.roles[TECH_ROLE];
      delete draft.roles[KIT];
    });
    const result = await cli(unregistered, KIT);
    expect(result.code, result.err).toBe(EXIT_OK);
    expect(JSON.parse(result.out)).toMatchObject({
      apps: [{ app: KIT, roles: [KIT], status: "available" }],
      items: [{ id: "sk-0002" }, { id: "sk-0003" }],
    });
  });

  it("attributes each shipment path to the exact merged revision, even when closure comes later", async () => {
    const shipped = await buildFixture();
    const kit = join(shipped.base, KIT);
    const layout = loadLayout(shipped.root);
    const definitions = [
      { id: "sk-0010", shipment: "release", title: "Release after merge" },
      { id: "sk-0011", shipment: "source", title: "Publish source" },
      { id: "sk-0012", shipment: "source", title: "Verify the wrong source revision" },
      { id: "sk-0013", shipment: "deployment", title: "Require actual deployment" },
      { id: "sk-0014", shipment: "source", title: "Keep verified work local" },
      { id: "sk-0015", shipment: null, title: "Keep an unresolved merge unverified" },
      {
        id: "sk-0016",
        shipment: "release",
        title: "Require exact integration for release evidence",
      },
    ] as const;
    const files = (status: string) =>
      Object.fromEntries(
        definitions.map(({ id, shipment, title }) => [
          `docs/work/${id}.md`,
          work(id, title, status, shipment === null ? {} : { shipment }),
        ]),
      );
    commit(kit, "Approve shipment paths", files("approved"));
    const merged = commit(kit, "Merge the exact implementation", { "src/feature.ts": "feature\n" });
    const release = commit(kit, "Prepare release", { VERSION: "2.0.0\n" });
    git(kit, "tag", "v2.0.0");
    const local = commit(kit, "Keep one revision local", { "src/local.ts": "local\n" });
    const closed = commit(kit, "Close completed work in a later commit", files("done"));
    git(kit, "tag", "v2.0.1");
    git(kit, "update-ref", "refs/remotes/origin/main", release);
    const store = Store.forLayout(TEST_CONTEXT, layout);
    const actor = { nativeId: CLAUDE_TECH, role: KIT };
    try {
      for (const { id } of definitions.filter(({ id }) => id !== "sk-0016")) {
        const sha =
          id === "sk-0015" ? "f".repeat(40) : id === "sk-0014" ? local : merged.slice(0, 12);
        recordEvidence(store, actor, { ref: { id, repository: KIT }, sha, stage: "merged" });
      }
      for (const id of ["sk-0013", "sk-0015", "sk-0016"]) {
        recordEvidence(store, actor, {
          ref: { id, repository: KIT },
          sha: release,
          stage: "published",
        });
      }
      recordEvidence(store, actor, {
        ref: { id: "sk-0011", repository: KIT },
        sha: merged,
        stage: "verified",
      });
      recordEvidence(store, actor, {
        ref: { id: "sk-0012", repository: KIT },
        sha: closed,
        stage: "verified",
      });
      recordEvidence(store, actor, {
        ref: { id: "sk-0014", repository: KIT },
        sha: local,
        stage: "verified",
      });
    } finally {
      store.close();
    }
    const result = all(shipped, KIT);
    expect(item(result, "sk-0010")).toMatchObject({
      delivery: {
        deployed: { sha: release, tag: "v2.0.0" },
        landing: { rule: "recorded-merge", sha: merged },
        onOrigin: true,
      },
      deliveryVerified: true,
      workFile: { commit: closed, shipment: "release" },
    });
    expect(item(result, "sk-0011")).toMatchObject({
      delivery: { deployed: null, landing: { sha: merged }, onOrigin: true },
      deliveryEvidence: "source",
      deliveryVerified: true,
      status: "done",
      workFile: { shipment: "source" },
    });
    expect(
      result.items.filter(({ id }) => ["sk-0012", "sk-0013", "sk-0014"].includes(id)),
    ).toMatchObject([
      { deliveryVerified: false, id: "sk-0012" },
      { deliveryVerified: false, id: "sk-0013" },
      { deliveryVerified: false, id: "sk-0014" },
    ]);
    // Only a declared shipment makes a done item unverified without its evidence.
    for (const [id, verified] of [
      ["sk-0015", null],
      ["sk-0016", false],
    ] as const) {
      expect(item(result, id)).toMatchObject({
        delivery: { deployed: null, landing: null },
        deliveryVerified: verified,
      });
    }
  });

  it("verifies recorded deployment ancestry retained outside the current branch", async () => {
    const shipped = await buildFixture();
    const { game, root } = shipped;
    git(game, "switch", "-c", "previous-main");
    const merged = commit(game, "Implement prior work", {
      "feature.js": "export const ok = true;\n",
    });
    const deployed = commit(game, "Deliver prior work", { "release.txt": "previous\n" });
    git(game, "switch", "main");
    const divergent = commit(game, "Develop current work", { "current.txt": "current\n" });
    const ids = ["sg-0020", "sg-0021", "sg-0022"];
    commit(
      game,
      "Record outcomes",
      Object.fromEntries(
        ids.map((id) => [`docs/work/${id}.md`, work(id, id, "done", { shipment: "deployment" })]),
      ),
    );
    const store = Store.forLayout(TEST_CONTEXT, loadLayout(root));
    try {
      const actor = { nativeId: CLAUDE_TECH, role: TECH_ROLE };
      for (const [id, merge, delivery] of [
        ["sg-0020", merged, deployed],
        ["sg-0021", divergent, deployed],
        ["sg-0022", merged, "a".repeat(40)],
      ] as const) {
        const ref = { id, repository: GAME };
        recordEvidence(store, actor, { ref, sha: merge, stage: "merged" });
        recordEvidence(store, actor, { ref, sha: delivery, stage: "deployed" });
      }
    } finally {
      store.close();
    }
    const status = all(shipped, GAME);
    expect(item(status, "sg-0020")).toMatchObject({
      deliveryEvidence: "deployed",
      deliverySource: { deployment: "store" },
      deliveryVerified: true,
    });
    expect(item(status, "sg-0021").deliveryVerified).toBe(false);
    expect(item(status, "sg-0022").deliveryVerified).toBe(false);
  });

  it("derives each status by precedence", () => {
    const statuses = Object.fromEntries(report.items.map((entry) => [entry.id, entry.status]));
    expect(statuses).toEqual({
      "request-new": "requested",
      "legacy-unmatched": "requested",
      "sg-0001": "approved",
      "sg-0002": "proposed",
      "sg-0003": "declined",
      "sg-0004": "cancelled",
      "sg-0005": "superseded",
      "sg-0006": "approved",
      "sg-0007": "approved",
      "sg-0008": "done",
      "sg-0009": "approved",
      "sg-0010": "approved",
      "sg-0011": "approved",
      "sg-0012": "in-progress",
      "sg-0013": "done",
      "sg-0014": "done",
      "sg-0015": "approved",
      "sg-0016": "deployed",
      "sk-0001": "done",
      "sk-0002": "approved",
      "sk-0003": "approved",
    });
    expect(item(report, "sg-0005").replacement).toBe("sg-0006");
    expect(item(report, "request-new")).toMatchObject({
      app: GAME,
      title: "Fixture request-new",
      workFile: null,
    });
  });

  it("keeps ID and title citations as heuristic lineage", () => {
    expect(item(report, "sg-0001").delivery.landing).toBeNull();
    expect(item(report, "sg-0007").delivery).toEqual({
      deployed: null,
      heuristicDeployment: null,
      landing: { at: expect.any(String), rule: "id", sha: fixture.sha.sg7 },
      onOrigin: true,
    });
    expect(item(report, "sg-0008").delivery.landing).toMatchObject({
      rule: "done-flip",
      sha: fixture.sha.sg8,
    });
    // A docs-only commit setting done still lands the item; the ID citation there does not.
    expect(item(report, "sg-0013").delivery.landing).toMatchObject({
      rule: "done-flip",
      sha: fixture.sha.sg13,
    });
    expect(item(report, "sk-0001").delivery.landing).toMatchObject({
      rule: "done-flip",
      sha: fixture.sha.sk1,
    });
    expect(item(report, "sg-0010").delivery).toMatchObject({
      landing: { rule: "title", sha: fixture.sha.sg10 },
      onOrigin: false,
    });
    expect(item(report, "sg-0011").delivery.landing).toBeNull();
    expect(item(report, "sg-0001").workFile?.addedIn).toBe(fixture.sha.approve);
    expect(item(report, "sg-0011").workFile?.addedIn).toBe(fixture.sha.number);
  });

  it("takes deployment only from recorded evidence and release tags", () => {
    for (const id of ["sg-0009", "sg-0015"]) {
      expect(item(report, id)).toMatchObject({
        delivery: { deployed: null, heuristicDeployment: null, landing: { rule: "id" } },
        deliverySource: { deployment: null, landing: null },
        deliveryVerified: null,
        status: "approved",
      });
    }
    expect(item(report, "sg-0016")).toMatchObject({
      delivery: { deployed: null, landing: { rule: "recorded-merge", sha: fixture.sha.sg9 } },
      deliveryEvidence: "deployed",
      deliverySource: { deployment: "store", landing: "store" },
      deliveryVerified: true,
      status: "deployed",
    });
    // A release tag counts only for `shipment: release` work.
    expect(item(report, "sk-0001").delivery).toMatchObject({
      deployed: null,
      heuristicDeployment: null,
    });
  });

  it("verifies done items only against a declared shipment", () => {
    for (const id of ["sg-0008", "sg-0013", "sg-0014"]) {
      expect(item(report, id)).toMatchObject({
        deliveryEvidence: null,
        deliveryVerified: null,
        status: "done",
      });
    }
    expect(run(fixture, { states: ["unverified"] }).items).toEqual([]);
  });

  it("joins imported requests, blockers and pending questions", () => {
    const sg6 = item(report, "sg-0006");
    expect(sg6).not.toHaveProperty("protocol");
    expect(sg6.requests).toMatchObject([{ id: "request-sg6", question: "pending", state: "open" }]);
    expect(sg6).toMatchObject({ blocked: false, waitingOnUser: true });
    expect(item(report, "sg-0012")).toMatchObject({
      blocked: true,
      blocker: "Waiting on the sidecar art",
      owner: `${GAME}/art`,
      status: "in-progress",
      waitingOnUser: false,
    });
    expect(item(report, "sg-0001")).toMatchObject({
      blocked: false,
      blocker: null,
      owner: null,
      requests: [{ id: "request-closed", owner: TECH_ROLE, state: "closed" }],
    });
    expect(report.items.map((entry) => entry.id)).not.toContain("request-closed");
    expect(item(report, "request-new")).toMatchObject({
      owner: null,
      requests: [{ id: "request-new", owner: TECH_ROLE, state: "open", userSource: true }],
      status: "requested",
    });
    expect(item(report, "sg-0002").waitingOnUser).toBe(true);
    expect(item(report, "sg-0001").waitingOnUser).toBe(true);
    expect(report.unmatchedRequests).toContainEqual(
      expect.objectContaining({
        id: "legacy-unmatched",
        // An owner of no app reads as the root app's.
        app: "game-coordinator",
        work: ["missing-0001"],
      }),
    );
  });

  it("lists only open items, each with a summary of its store record", async () => {
    const open = run(fixture);
    expect(open.items.map((entry) => entry.id)).toEqual(
      report.items
        .filter(({ status }) => !["cancelled", "declined", "done", "superseded"].includes(status))
        .map(({ id }) => id),
    );
    expect(open.items.map((entry) => entry.id)).not.toContain("sg-0008");
    const record = item(report, "sg-0016").store!;
    expect(record.evidence.length).toBeGreaterThan(1);
    const last = record.evidence.at(-1)!;
    expect(item(open, "sg-0016").store).toEqual({
      latestEvidence: { at: last.at, ref: last.ref, sha: fixture.sha.sg15, stage: "deployed" },
      state: record.state,
    });
    expect(item(open, "sg-0001").store).toBeNull();
    const json = JSON.parse((await cli(fixture)).out) as StatusReport;
    expect(Object.keys(json).sort()).toEqual([
      "activeHolds",
      "apps",
      "filters",
      "items",
      "pendingQuestions",
      "root",
      "schema",
      "store",
      "unmatchedRequests",
      "unread",
    ]);
    expect(json.unmatchedRequests.every(({ closedAt }) => closedAt === null)).toBe(true);
  });

  it("lists only open user-originated items under the deprecated --audit", () => {
    const audit = run(fixture, { audit: true });
    expect(audit.items.map((entry) => entry.id)).toEqual(["request-new", "sg-0002"]);
    expect(item(report, "sg-0008")).toMatchObject({
      delivery: {
        deployed: null,
        landing: { sha: fixture.sha.sg8 },
        onOrigin: true,
      },
      workFile: {
        addedIn: fixture.sha.approve,
        commit: fixture.sha.sg8,
        path: "docs/work/sg-0008.md",
      },
    });
  });

  it("filters by address, repeated state and since", () => {
    expect(run(fixture, { address: KIT }).items.map((entry) => entry.id)).toEqual([
      "sk-0002",
      "sk-0003",
    ]);
    expect(run(fixture, { address: KIT }).apps.map(({ app }) => app)).toEqual([KIT]);
    expect(run(fixture, { address: `${GAME}/art` }).items.map((entry) => entry.id)).toEqual([
      "sg-0012",
    ]);
    expect(run(fixture, { states: ["landed", "deployed"] }).items.map((entry) => entry.id)).toEqual(
      ["sg-0016"],
    );
    // The deprecated --since limits only the closed items --state selects.
    const since = item(report, "sg-0014").delivery.landing!.at;
    const recent = run(fixture, { address: GAME, since });
    expect(recent.items.map((entry) => entry.id)).toContain("sg-0015");
    expect(recent.items.map((entry) => entry.id)).not.toContain("sg-0013");
    expect(
      run(fixture, { address: GAME, since, states: ["done"] }).items.map(({ id }) => id),
    ).toEqual(["sg-0014"]);
    const future = run(fixture, { address: TECH_ROLE, since: "2100-01-01" });
    expect(future.pendingQuestions).toMatchObject([{ id: "exact-question", work: "sg-0001" }]);
    expect(future.unread).toMatchObject([
      { id: UNREAD, to: TECH_ROLE, wake: { outcome: "unknown" } },
    ]);
    expect(future.activeHolds).toMatchObject([{ id: "exact-hold", scope: "role" }]);
    const kit = run(fixture, { address: KIT });
    expect([kit.pendingQuestions, kit.unread, kit.activeHolds]).toEqual([[], [], []]);
    expect(() => run(fixture, { address: "nowhere" })).toThrow("unknown app: nowhere");
    expect(() => run(fixture, { address: "No/where" })).toThrow(StatusUsageError);
  });

  it("reads only the store with --store-only, without the apps' Git", async () => {
    const full = run(fixture, { address: TECH_ROLE });
    const stored = await cli(fixture, TECH_ROLE, "--store-only");
    expect(stored.code, stored.err).toBe(EXIT_OK);
    const json = JSON.parse(stored.out);
    expect(Object.keys(json).sort()).toEqual([
      "activeHolds",
      "filters",
      "pendingQuestions",
      "root",
      "schema",
      "staleChannels",
      "store",
      "storeOnly",
      "unread",
    ]);
    expect(json).toMatchObject({
      staleChannels: [],
      activeHolds: JSON.parse(JSON.stringify(full.activeHolds)),
      pendingQuestions: JSON.parse(JSON.stringify(full.pendingQuestions)),
      store: { status: "available" },
      storeOnly: true,
      unread: JSON.parse(JSON.stringify(full.unread)),
    });
    // No app checkout is read: a missing one leaves the store-only report complete.
    const moved = await buildFixture();
    renameSync(moved.game, join(moved.base, "moved-game"));
    expect((await cli(moved, "--store-only")).code).toBe(EXIT_OK);
    const markdown = await cli(moved, "--store-only", "--format", "markdown");
    expect(markdown.out).toContain("## Active holds");
    expect(markdown.out).not.toContain("## Requests without a work file");
    expect(markdown.out).not.toContain(`## ${GAME}`);
    for (const extra of [["--since", "2026-01-01"], ["--state", "done"], ["--audit"]]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await cli(fixture, "--store-only", ...extra)).code).toBe(EXIT_USAGE);
    }
  });

  it("refuses with a store refusal a retry cannot clear, after the partial report", async () => {
    const pointed = await buildFixture();
    writeFileSync(join(pointed.root, ".coordination-kit", "work-protocol.json"), "{}\n");
    const result = await cli(pointed);
    expect(result).toMatchObject({ code: EXIT_REFUSED });
    expect(JSON.parse(result.err)).toMatchObject({ error: "external-state-root" });
    expect(JSON.parse(result.out).store).toEqual({
      reason: "external-state-root",
      status: "unavailable",
    });
    // The reason keeps a store refusal's own code; only an unexpected failure is store-unreadable.
    expect(storeUnavailableReason(new StoreError("journal-corrupt"))).toBe("journal-corrupt");
    expect(storeUnavailableReason(new Error("EIO: i/o error"))).toBe("store-unreadable");
  });

  it("takes one optional address and none of the removed scope options", async () => {
    expect(() => run(fixture, { address: `${GAME}/*` })).toThrow(StatusUsageError);
    const removed = [
      ["--app", GAME],
      ["--kit", KIT],
      ["--role", TECH_ROLE],
      ["--workspace", "other"],
      ["--scope", "all"],
      ["--verify-since", AT],
      ["--json"],
      ["Missing"],
      [GAME, KIT],
    ];
    const invalid = await Promise.all(removed.map((args) => cli(fixture, ...args)));
    expect(invalid.map(({ code }) => code)).toEqual(removed.map(() => EXIT_USAGE));
    const unknown = await cli(fixture, "missing");
    expect(unknown).toMatchObject({ code: EXIT_REFUSED, out: "" });
    expect(unknown.err).toBe('{"error":"unknown-address"}\n');
  });

  it("scopes approved work by its owner, then by its design area", async () => {
    const scoped = await buildFixture();
    const art = `${GAME}/art`;
    commit(scoped.game, "Assign approved work", {
      "docs/work/sg-0017.md": work("sg-0017", "Assigned to Art", "approved", { owner: art }),
      "docs/work/sg-0018.md": work("sg-0018", "Owned by its design area", "approved"),
      "docs/work/sg-0019.md": work("sg-0019", "Assigned to Gameplay", "approved", {
        owner: `${GAME}/gameplay`,
      }),
    });

    const artItems = run(scoped, { address: art, states: ["approved"] });
    const techItems = run(scoped, { address: TECH_ROLE, states: ["approved"] });

    expect(item(artItems, "sg-0017")).toMatchObject({ status: "approved", store: null });
    expect(item(techItems, "sg-0018")).toMatchObject({ status: "approved", store: null });
    expect(artItems.items.map(({ id }) => id)).not.toContain("sg-0018");
    expect(techItems.items.map(({ id }) => id)).not.toContain("sg-0017");
    expect(techItems.items.map(({ id }) => id)).not.toContain("sg-0019");
  });

  it("prints JSON by default and a digest per app with --format markdown", async () => {
    const json = await cli(fixture);
    expect(json.code).toBe(EXIT_OK);
    expect(JSON.parse(json.out)).toMatchObject({ schema: 3 });
    const digest = await cli(fixture, "--format", "markdown");
    expect(digest.code).toBe(EXIT_OK);
    expect(digest.out).toContain(`Codex thread ${CODEX_TECH}`);
    expect(digest.out).toContain("Option 1. First (First candidate.)\n  - Option 2. Second");
    expect(digest.out).toContain("## Unread originals (1)");
    expect(digest.out).toContain(`- ${UNREAD} (${TECH_ROLE}) unknown`);
    const section = digest.out.split(`## ${GAME}\n`)[1]!.split("\n## ")[0]!;
    expect(section.match(/^### .*$/gm)).toEqual([
      "### Done",
      "### In progress",
      "### New",
      "### Outstanding",
      "### Waiting on the user",
    ]);
    const under = (heading: string) =>
      section
        .split(`### ${heading}\n`)[1]!
        .split("\n### ")[0]!
        .match(/^- (\S+?)[:\s]/gm);
    // Closed items are left out; Done holds deployed items awaiting closure.
    expect(under("Done")).toEqual(["- sg-0016:"]);
    expect(under("In progress")).toEqual(["- sg-0012:"]);
    expect(under("New")).toEqual(["- request-new:"]);
    expect(under("Outstanding")).toEqual([
      "- sg-0007:",
      "- sg-0009:",
      "- sg-0010:",
      "- sg-0011:",
      "- sg-0015:",
    ]);
    expect(digest.out).not.toContain("(unverified)");
    const compactFixture = await buildFixture();
    const gapPath = "docs/work/sg-0014.md";
    const gapFile = readFileSync(join(compactFixture.game, gapPath), "utf8");
    commit(compactFixture.game, "Declare the historical delivery boundary", {
      [gapPath]: gapFile.replace("status: done", "status: done\nshipment: deployment"),
    });
    const compact = await cli(compactFixture, GAME, "--format", "markdown");
    expect(compact.code, compact.err).toBe(EXIT_OK);
    expect(compact.out).not.toContain("sg-0014:");
    expect(compact.out).toContain("sg-0012:");
    const gaps = await cli(compactFixture, GAME, "--format", "markdown", "--state", "unverified");
    expect(gaps.out.match(/^- .*\(unverified\).*$/gm)).toEqual([
      expect.stringMatching(/^- sg-0014: Done after the cutoff \(unverified\) \(done; /),
    ]);
    expect(under("Waiting on the user")).toEqual(["- sg-0001:", "- sg-0002:", "- sg-0006:"]);
    expect(digest.out).toContain("## Recorded pending questions");
    expect(digest.out).toContain("## Active holds");
    expect(digest.out).toContain("## Requests without a work file");
    expect(await cli(fixture, "--state", "shipped")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("--state must be one of"),
      out: "",
    });
    expect((await cli(fixture, "--since", "yesterday")).code).toBe(EXIT_USAGE);
    expect((await cli(fixture, "nowhere")).code).toBe(EXIT_REFUSED);
    expect((await cli(fixture, "No/where")).code).toBe(EXIT_USAGE);
  });

  it("still accepts the deprecated --since and --audit", async () => {
    const since = await cli(fixture, "--since", "2026-01-01", "--format", "markdown");
    expect(since.code, since.err).toBe(EXIT_OK);
    expect(since.out).toContain("Filters: scope all; since 2026-01-01.");
    const audit = await cli(fixture, "--audit");
    expect(audit.code, audit.err).toBe(EXIT_OK);
    expect(JSON.parse(audit.out).filters).toMatchObject({ audit: true });
  });

  it("writes nothing: trees, refs and coordinator state are unchanged", async () => {
    const before = fingerprint(fixture.base);
    await cli(fixture, "--format", "markdown");
    await cli(fixture, "--audit");
    expect(fingerprint(fixture.base)).toEqual(before);
  });

  it("reads each repository in a fixed number of git calls", () => {
    const measure = () => {
      const calls: { cwd: string; command: string }[] = [];
      collectStatus({ git: countingGit(calls), io: { env: {} } }, fixture.root, ALL);
      return { calls };
    };
    const first = measure();
    const logs = first.calls.filter((call) => call.command === "log");
    expect(logs).toHaveLength(6);
    // Two per app, to resolve its checkout.
    expect(first.calls.filter((call) => call.command === "rev-parse")).toHaveLength(6);

    const files: Record<string, string> = {};
    for (let index = 100; index < 130; index += 1) {
      files[`docs/work/sg-0${index}.md`] = work(`sg-0${index}`, `Bulk item ${index}`, "approved");
    }
    commit(fixture.game, "Approve the bulk items", files);
    for (let index = 100; index < 130; index += 10) {
      commit(fixture.game, `Land sg-0${index}`, { [`src/bulk-${index}.ts`]: `${index}\n` });
    }
    const second = measure();
    expect(second.calls.map((call) => call.command)).toEqual(
      first.calls.map((call) => call.command),
    );
    const bulk = run(fixture, { address: GAME }).items.filter(
      (entry) => entry.id.startsWith("sg-01") && entry.delivery.landing?.rule === "id",
    );
    expect(bulk.map(({ id }) => id).sort()).toEqual(["sg-0100", "sg-0110", "sg-0120"]);
  });
});

describe("status with a configured default branch and remote", () => {
  it("reads the configured branch and its remote-tracking ref, not main", () => {
    const base = mkdtempSync(join(tmpdir(), "status-branch-"));
    const root = join(base, "project");
    mkdirSync(root, { recursive: true });
    git(root, "init", "-q", "-b", "trunk");
    const landed = commit(root, "Approve sp-0001", {
      ".gitignore": "/.coordination-kit/\n",
      "coordination-kit.json": `${JSON.stringify({
        apps: { project: { path: "." } },
        defaultBranch: "trunk",
        remote: "upstream",
        schema: 2,
      })}\n`,
      "docs/work/sp-0001.md": work("sp-0001", "On the trunk", "approved"),
    });
    const local = commit(root, "Add the trunk change (sp-0001)", { "src/a.ts": "a\n" });
    git(root, "update-ref", "refs/remotes/upstream/trunk", landed);
    git(root, "branch", "main", landed);
    git(root, "update-ref", "refs/remotes/origin/main", landed);

    const report = collectStatus({ git: systemGit({}), io: { env: {} } }, root, ALL);
    expect(report.apps).toMatchObject([
      { app: "project", main: local, originMain: landed, status: "available" },
    ]);
    expect(item(report, "sp-0001").delivery).toMatchObject({
      landing: { rule: "id", sha: local },
      onOrigin: false,
    });
  });
});
