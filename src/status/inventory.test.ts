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
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { main } from "../cli.ts";
import { EXIT_INVALID, EXIT_OK } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { type GitRunner, systemGit } from "../core/git.ts";
import {
  CLAUDE_COORDINATOR,
  CLAUDE_TECH,
  CODEX_TECH,
  TEST_CLOCK,
  TEST_CONTEXT,
} from "../core/testFixtures.ts";
import type { Registry } from "../registry/schema.ts";
import { createRegistry, updateRegistry } from "../registry/store.ts";
import { Store } from "../store/db.ts";
import { appendImportedRequest, type ImportedRequest } from "../store/testStore.ts";
import { recordEvidence, type WorkEvidence } from "../store/work-records/work.ts";
import { workVerify } from "../work/live.ts";
import { commit, git, IDS, itemOf, live, liveFixture } from "../work/testLive.ts";
import type { ShipmentPath } from "../workfiles/files.ts";
import { collectInventory, type WorkInventory, workShipmentVerified } from "./collect.ts";

const GAME = "sample-game";
const KIT = "sample-kit";
const TECH_ROLE = `${GAME}/tech`;
const AT = "2026-10-01T00:00:00.000Z";
/** No forge on the remote: no CI to wait for. */
const NO_CI = () => Promise.resolve(undefined);

/** Fixture checkouts, removed after the file's tests. */
const bases: string[] = [];
afterAll(() => {
  for (const base of bases) {
    rmSync(base, { force: true, recursive: true });
  }
});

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
  const base = mkdtempSync(join(tmpdir(), "inventory-fixture-"));
  bases.push(base);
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
  git(game, "remote", "add", "origin", join(game, "unused-remote"));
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
  git(kit, "remote", "add", "origin", join(kit, "unused-remote"));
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

/** Every item, open and closed, with its full store record; only the app's items when named. */
function all(fixture: Pick<Fixture, "root">, app: string | null = null): WorkInventory {
  const inventory = collectInventory({ git: systemGit({}), io: { env: {} } }, fixture.root);
  return app === null
    ? inventory
    : { ...inventory, items: inventory.items.filter((entry) => entry.app === app) };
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

async function command(fixture: Fixture, args: readonly string[]) {
  let out = "";
  let err = "";
  const code = await main(
    { cwd: "/nonexistent", env: {}, err: (text) => (err += text), out: (text) => (out += text) },
    ["--root", fixture.root, ...args],
  );
  return { code, err, out };
}

function ids(entries: readonly { readonly id: string }[]): string[] {
  return entries.map(({ id }) => id);
}

function cli(fixture: Fixture, ...args: string[]) {
  return command(fixture, ["status", ...args]);
}

function workList(fixture: Fixture, ...args: string[]) {
  return command(fixture, ["work", "list", ...args]);
}

describe("work inventory", () => {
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

    const result = await workList(missing);

    expect(result).toMatchObject({
      code: EXIT_INVALID,
      err: "coordination-kit: status-incomplete\n",
    });
    expect(JSON.parse(result.out).apps).toContainEqual(
      expect.objectContaining({ app: GAME, path: missing.game, status: "unavailable" }),
    );
    // Status reads no app checkout, so the missing one leaves it complete.
    expect((await cli(missing)).code).toBe(EXIT_OK);
  });

  it("reads configured apps whether or not their roles are registered", async () => {
    const unregistered = await buildFixture();
    updateRegistry(TEST_CLOCK, loadLayout(unregistered.root), 1, (draft) => {
      delete draft.roles[`${GAME}/art`];
      delete draft.roles[TECH_ROLE];
      delete draft.roles[KIT];
    });
    const result = await workList(unregistered);
    expect(result.code, result.err).toBe(EXIT_OK);
    const listed = JSON.parse(result.out);
    expect(listed.apps).toContainEqual(
      expect.objectContaining({ app: KIT, roles: [KIT], status: "available" }),
    );
    expect(
      listed.items
        .filter(({ app }: { app: string }) => app === KIT)
        .map(({ id }: { id: string }) => id),
    ).toEqual(["sk-0002", "sk-0003"]);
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
    expect(report.items.filter((entry) => entry.deliveryVerified === false)).toEqual([]);
  });

  it("joins imported requests and blockers", () => {
    const sg6 = item(report, "sg-0006");
    expect(sg6).not.toHaveProperty("protocol");
    expect(sg6.requests).toMatchObject([{ id: "request-sg6", question: "pending", state: "open" }]);
    expect(sg6).toMatchObject({ blocked: false });
    expect(item(report, "sg-0012")).toMatchObject({
      blocked: true,
      blocker: "Waiting on the sidecar art",
      owner: `${GAME}/art`,
      status: "in-progress",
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
    expect(report.unmatchedRequests).toContainEqual(
      expect.objectContaining({
        id: "legacy-unmatched",
        // An owner of no app reads as the root app's.
        app: "game-coordinator",
        work: ["missing-0001"],
      }),
    );
  });

  it("lists the open items and open requests, and finds a closed item by search", async () => {
    const listed = JSON.parse((await workList(fixture)).out);
    expect(ids(listed.items)).toEqual(
      ids(
        report.items.filter(
          ({ status }) => !["cancelled", "declined", "done", "superseded"].includes(status),
        ),
      ),
    );
    expect(ids(listed.requests)).toEqual(
      ids(report.unmatchedRequests.filter(({ closedAt }) => closedAt === null)),
    );
    expect(ids(listed.requests)).toContain("legacy-unmatched");
    // A search still reaches closed items.
    expect(ids(JSON.parse((await workList(fixture, "sg-0008")).out).items)).toEqual(["sg-0008"]);
  });

  it("keeps the approval evidence of user-originated items", () => {
    expect(ids(report.items.filter((entry) => entry.userOriginated))).toEqual([
      "request-new",
      "sg-0002",
      "sg-0008",
    ]);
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

  it("assigns approved work to its owner, then to its design area", async () => {
    const scoped = await buildFixture();
    const art = `${GAME}/art`;
    commit(scoped.game, "Assign approved work", {
      "docs/work/sg-0017.md": work("sg-0017", "Assigned to Art", "approved", { owner: art }),
      "docs/work/sg-0018.md": work("sg-0018", "Owned by its design area", "approved"),
      "docs/work/sg-0019.md": work("sg-0019", "Assigned to Gameplay", "approved", {
        owner: `${GAME}/gameplay`,
      }),
    });
    const listed = JSON.parse((await workList(scoped)).out) as {
      items: { id: string; owner: string | null }[];
    };
    const owners = Object.fromEntries(listed.items.map(({ id, owner }) => [id, owner]));
    expect([owners["sg-0017"], owners["sg-0018"], owners["sg-0019"]]).toEqual([
      art,
      TECH_ROLE,
      `${GAME}/gameplay`,
    ]);
  });

  it("writes nothing: trees, refs and coordinator state are unchanged", async () => {
    const before = fingerprint(fixture.base);
    await cli(fixture, "--format", "text");
    await workList(fixture);
    await workList(fixture, "--state", "closed", "--since", "2026-01-01", "--audit");
    expect(fingerprint(fixture.base)).toEqual(before);
  });

  it("reads each repository in a fixed number of git calls", async () => {
    // Its own fixture: the test commits.
    const grown = await buildFixture();
    const measure = () => {
      const calls: { cwd: string; command: string }[] = [];
      collectInventory({ git: countingGit(calls), io: { env: {} } }, grown.root);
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
    commit(grown.game, "Approve the bulk items", files);
    for (let index = 100; index < 130; index += 10) {
      commit(grown.game, `Land sg-0${index}`, { [`src/bulk-${index}.ts`]: `${index}\n` });
    }
    const second = measure();
    expect(second.calls.map((call) => call.command)).toEqual(
      first.calls.map((call) => call.command),
    );
    const bulk = all(grown, GAME).items.filter(
      (entry) => entry.id.startsWith("sg-01") && entry.delivery.landing?.rule === "id",
    );
    expect(bulk.map(({ id }) => id).sort()).toEqual(["sg-0100", "sg-0110", "sg-0120"]);
  });
});

describe("work inventory with a default branch the only remote names", () => {
  it("reads the remote's HEAD branch and its remote-tracking ref, not main", () => {
    const base = mkdtempSync(join(tmpdir(), "inventory-branch-"));
    bases.push(base);
    const root = join(base, "project");
    mkdirSync(root, { recursive: true });
    git(root, "init", "-q", "-b", "trunk");
    const landed = commit(root, "Approve sp-0001", {
      ".gitignore": "/.coordination-kit/\n",
      "coordination-kit.json": `${JSON.stringify({
        apps: { project: { path: "." } },
        schema: 2,
      })}\n`,
      "docs/work/sp-0001.md": work("sp-0001", "On the trunk", "approved"),
    });
    const local = commit(root, "Add the trunk change (sp-0001)", { "src/a.ts": "a\n" });
    git(root, "remote", "add", "upstream", join(root, "unused-remote"));
    git(root, "update-ref", "refs/remotes/upstream/trunk", landed);
    git(root, "symbolic-ref", "refs/remotes/upstream/HEAD", "refs/remotes/upstream/trunk");
    git(root, "branch", "main", landed);

    const report = collectInventory({ git: systemGit({}), io: { env: {} } }, root);
    expect(report.apps).toMatchObject([
      { app: "project", main: local, originMain: landed, status: "available" },
    ]);
    expect(item(report, "sp-0001").delivery).toMatchObject({
      landing: { rule: "id", sha: local },
      onOrigin: false,
    });
  });
});

/** Record each `[id, sha, stage]` of the app's items as the actor. */
function record(
  root: string,
  actor: { readonly nativeId: string; readonly role: string },
  repository: string,
  entries: readonly (readonly [string, string, WorkEvidence["stage"]])[],
): void {
  const store = Store.forLayout(TEST_CONTEXT, loadLayout(root));
  try {
    for (const [id, sha, stage] of entries) {
      recordEvidence(store, actor, { ref: { id, repository }, sha, stage });
    }
  } finally {
    store.close();
  }
}

/** Each item's `deliveryVerified` from the inventory `work list` reads. */
function listedVerified(root: string, app: string, workIds: readonly string[]) {
  const report = all({ root }, app);
  return Object.fromEntries(workIds.map((id) => [id, item(report, id).deliveryVerified]));
}

/** Whether `work verify` would accept each item's shipment, derived from Git history. */
function historyVerified(
  context: ReturnType<typeof live>,
  app: string,
  workIds: readonly string[],
) {
  const store = Store.forLayout(TEST_CONTEXT, context.layout);
  try {
    return Object.fromEntries(
      workIds.map((id) => [
        id,
        workShipmentVerified(context.git, itemOf(context, app, id).app, store, id),
      ]),
    );
  } finally {
    store.close();
  }
}

// `work list` reports a closed item's recorded evidence as recorded; `work verify` checks it
// against history (the shipment matcher, which open items also go through).
describe("closed item delivery", () => {
  const KIT_OWNER = { nativeId: IDS.kit, role: KIT };
  it("attributes each shipment path to the exact merged revision, even when closure comes later", async () => {
    const fixture = liveFixture();
    bases.push(fixture.base);
    const { kit } = fixture;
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
    const workIds = definitions.map(({ id }) => id);
    const files = (status: string) =>
      Object.fromEntries(
        definitions.map(({ id, shipment, title }) => [
          `docs/work/${id}.md`,
          work(id, title, status, shipment === null ? {} : { shipment }),
        ]),
      );
    commit(kit, "Approve shipment paths", files("approved"));
    const merged = commit(kit, "Merge the exact implementation", {
      "src/feature.ts": "feature\n",
    });
    const release = commit(kit, "Prepare release", { VERSION: "2.0.0\n" });
    git(kit, "tag", "v2.0.0");
    const local = commit(kit, "Keep one revision local", { "src/local.ts": "local\n" });
    git(kit, "remote", "add", "origin", join(kit, "unused-remote"));
    git(kit, "update-ref", "refs/remotes/origin/main", release);
    record(fixture.root, KIT_OWNER, KIT, [
      ...workIds
        .filter((id) => id !== "sk-0016")
        .map(
          (id) =>
            [
              id,
              id === "sk-0015" ? "f".repeat(40) : id === "sk-0014" ? local : merged.slice(0, 12),
              "merged",
            ] as const,
        ),
      ...(["sk-0013", "sk-0015", "sk-0016"] as const).map(
        (id) => [id, release, "published"] as const,
      ),
      ["sk-0011", merged, "verified"],
      ["sk-0014", local, "verified"],
    ]);

    // Open, each item goes through the shipment matcher.
    const open = all(fixture, KIT);
    expect(item(open, "sk-0010")).toMatchObject({
      delivery: {
        deployed: { sha: release, tag: "v2.0.0" },
        landing: { rule: "recorded-merge", sha: merged },
        onOrigin: true,
      },
      deliveryVerified: true,
    });
    expect(item(open, "sk-0011")).toMatchObject({
      delivery: { deployed: null, landing: { sha: merged }, onOrigin: true },
      deliveryEvidence: "source",
      deliveryVerified: true,
    });
    for (const id of ["sk-0015", "sk-0016"]) {
      expect(item(open, id).delivery).toMatchObject({ deployed: null, landing: null });
    }

    const closed = commit(kit, "Close completed work in a later commit", files("done"));
    git(kit, "tag", "v2.0.1");
    record(fixture.root, KIT_OWNER, KIT, [["sk-0012", closed, "verified"]]);

    // `work list` takes the recorded stages at face value: no release tag, origin or exact
    // revision check.
    expect(item(all(fixture, KIT), "sk-0010")).toMatchObject({
      status: "done",
      workFile: { commit: closed, shipment: "release" },
    });
    expect(listedVerified(fixture.root, KIT, workIds)).toEqual({
      "sk-0010": false,
      "sk-0011": true,
      "sk-0012": false,
      "sk-0013": false,
      "sk-0014": true,
      "sk-0015": true,
      "sk-0016": true,
    });
    const context = live(fixture, IDS.kit);
    expect(historyVerified(context, KIT, workIds)).toEqual({
      "sk-0010": true,
      "sk-0011": true,
      "sk-0012": false,
      "sk-0013": false,
      "sk-0014": false,
      "sk-0015": false,
      "sk-0016": false,
    });
    for (const id of ["sk-0013", "sk-0014"]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(workVerify(context, itemOf(context, KIT, id), NO_CI)).rejects.toThrow(
        "work-shipment-unverified",
      );
    }
    for (const id of ["sk-0010", "sk-0011"]) {
      // eslint-disable-next-line no-await-in-loop
      const verified = await workVerify(context, itemOf(context, KIT, id), NO_CI);
      expect(verified.record.state, id).toBe("finished");
    }
  });

  it("verifies recorded deployment ancestry retained outside the current branch", async () => {
    const fixture = liveFixture();
    bases.push(fixture.base);
    const { game } = fixture;
    const workIds = ["sg-0020", "sg-0021", "sg-0022"];
    const files = (status: string) =>
      Object.fromEntries(
        workIds.map((id) => [
          `docs/work/${id}.md`,
          work(id, id, status, { shipment: "deployment" }),
        ]),
      );
    commit(game, "Approve the outcomes", files("approved"));
    git(game, "switch", "-q", "-c", "previous-main");
    const merged = commit(game, "Implement prior work", {
      "feature.js": "export const ok = true;\n",
    });
    const deployed = commit(game, "Deliver prior work", { "release.txt": "previous\n" });
    git(game, "switch", "-q", "main");
    const divergent = commit(game, "Develop current work", { "current.txt": "current\n" });
    record(
      fixture.root,
      { nativeId: IDS.tech, role: TECH_ROLE },
      GAME,
      (
        [
          ["sg-0020", merged, deployed],
          ["sg-0021", divergent, deployed],
          ["sg-0022", merged, "a".repeat(40)],
        ] as const
      ).flatMap(([id, merge, delivery]) => [
        [id, merge, "merged"] as const,
        [id, delivery, "deployed"] as const,
      ]),
    );

    const open = all(fixture, GAME);
    expect(item(open, "sg-0020")).toMatchObject({
      deliveryEvidence: "deployed",
      deliverySource: { deployment: "store" },
      deliveryVerified: true,
    });
    for (const id of ["sg-0021", "sg-0022"]) {
      expect(item(open, id)).toMatchObject({ deliveryEvidence: null, status: "landed" });
    }

    commit(game, "Record outcomes", files("done"));
    expect(listedVerified(fixture.root, GAME, workIds)).toEqual({
      "sg-0020": true,
      "sg-0021": true,
      "sg-0022": true,
    });
    const tech = live(fixture, IDS.tech);
    expect(historyVerified(tech, GAME, workIds)).toEqual({
      "sg-0020": true,
      "sg-0021": false,
      "sg-0022": false,
    });
    await expect(workVerify(tech, itemOf(tech, GAME, "sg-0021"), NO_CI)).rejects.toThrow(
      "work-shipment-unverified",
    );
  });
});
