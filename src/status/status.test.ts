import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { main } from "../cli.ts";
import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import {
  CLAUDE_COORDINATOR,
  CLAUDE_TECH,
  CODEX_TECH,
  TEST_CLOCK,
  TEST_CONTEXT,
} from "../core/testFixtures.ts";
import { createRegistry, type Registry } from "../registry/index.ts";
import { Store } from "../store/db.ts";
import { openQuestion, setHold } from "../store/decisions/questions.ts";
import { sendMessage } from "../store/messages/messages.ts";
import { StoreError } from "../store/types.ts";
import { collectStatus, type StatusReport, StatusUsageError } from "./collect.ts";
import { storeUnavailableReason } from "./sources.ts";

const GAME = "sample-game";
const KIT = "sample-kit";
const TECH_ROLE = `${GAME}/tech`;
const UNREAD = "00000000-0000-4000-8000-000000000970";
const AT = "2026-10-01T00:00:00.000Z";

/** Fixture roots, removed after the file's tests. */
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) {
    rmSync(root, { force: true, recursive: true });
  }
});

/**
 * A configuration, a registry and a store with a pending question, an unread message and a hold.
 * Status reads no app checkout, so no app has one; the root is an empty Git checkout with its state
 * ignored, as the store requires.
 */
function buildFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "status-fixture-"));
  roots.push(root);
  execFileSync("git", ["init", "-q", "--initial-branch=main"], { cwd: root });
  writeFileSync(join(root, ".gitignore"), "/.coordination-kit/\n");
  writeFileSync(
    join(root, "coordination-kit.json"),
    `${JSON.stringify({
      apps: {
        [GAME]: {
          defaultRole: "tech",
          name: "Sample",
          path: `../${GAME}`,
          roles: ["art", "gameplay", "tech"],
        },
        "game-coordinator": { path: "." },
        [KIT]: { path: `../${KIT}` },
      },
      schema: 2,
    })}\n`,
  );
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
  return root;
}

function run(root: string, address: string | null = null): StatusReport {
  return collectStatus({ io: { env: {} } }, root, address);
}

async function cli(root: string, ...args: string[]) {
  let out = "";
  let err = "";
  const code = await main(
    { cwd: "/nonexistent", env: {}, err: (text) => (err += text), out: (text) => (out += text) },
    ["--root", root, "status", ...args],
  );
  return { code, err, out };
}

describe("status", () => {
  let fixture: string;

  beforeAll(() => {
    fixture = buildFixture();
  });

  it("reports only the store sections", async () => {
    const json = await cli(fixture);
    expect(json.code, json.err).toBe(EXIT_OK);
    const status = JSON.parse(json.out) as StatusReport;
    expect(Object.keys(status).sort()).toEqual([
      "activeHolds",
      "filters",
      "pendingQuestions",
      "root",
      "schema",
      "staleChannels",
      "store",
      "unread",
    ]);
    expect(status).toMatchObject({
      filters: { address: null },
      schema: 3,
      staleChannels: [],
      store: { status: "available" },
    });
  });

  it("scopes the store sections by address", () => {
    const tech = run(fixture, TECH_ROLE);
    expect(tech.filters).toEqual({ address: TECH_ROLE });
    expect(tech.pendingQuestions).toMatchObject([{ id: "exact-question", work: "sg-0001" }]);
    expect(tech.unread).toMatchObject([
      { id: UNREAD, to: TECH_ROLE, wake: { outcome: "unknown" } },
    ]);
    expect(tech.activeHolds).toMatchObject([{ id: "exact-hold", scope: "role" }]);
    const kit = run(fixture, KIT);
    expect([kit.pendingQuestions, kit.unread, kit.activeHolds]).toEqual([[], [], []]);
    expect(() => run(fixture, "nowhere")).toThrow("unknown app: nowhere");
    expect(() => run(fixture, "No/where")).toThrow(StatusUsageError);
  });

  it("accepts and ignores the deprecated --store-only, --state, --since and --audit", async () => {
    const plain = await cli(fixture, TECH_ROLE);
    for (const extra of [
      ["--store-only"],
      ["--since", "2026-01-01"],
      ["--since", "yesterday"],
      ["--state", "done", "--state", "shipped"],
      ["--audit"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await cli(fixture, TECH_ROLE, ...extra), extra.join(" ")).toEqual(plain);
    }
  });

  it("refuses with a store refusal a retry cannot clear, after the partial report", async () => {
    const pointed = buildFixture();
    writeFileSync(join(pointed, ".coordination-kit", "work-protocol.json"), "{}\n");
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
    expect(() => run(fixture, `${GAME}/*`)).toThrow(StatusUsageError);
    const removed = [
      ["--app", GAME],
      ["--kit", KIT],
      ["--role", TECH_ROLE],
      ["--workspace", "other"],
      ["--scope", "all"],
      ["--verify-since", AT],
      ["--json"],
      ["--format", "yaml"],
      ["Missing"],
      [GAME, KIT],
    ];
    const invalid = await Promise.all(removed.map((args) => cli(fixture, ...args)));
    expect(invalid.map(({ code }) => code)).toEqual(removed.map(() => EXIT_USAGE));
    const unknown = await cli(fixture, "missing");
    expect(unknown).toMatchObject({ code: EXIT_REFUSED, out: "" });
    expect(unknown.err).toBe('{"error":"unknown-address"}\n');
  });

  it("prints the store sections as a digest with --format markdown", async () => {
    const digest = await cli(fixture, "--format", "markdown");
    expect(digest.code).toBe(EXIT_OK);
    expect(digest.out).toContain("Scope: all.");
    expect(digest.out).toContain(`Codex thread ${CODEX_TECH}`);
    expect(digest.out).toContain("Option 1. First (First candidate.)\n  - Option 2. Second");
    expect(digest.out).toContain("## Unread originals (1)");
    expect(digest.out).toContain(`- ${UNREAD} (${TECH_ROLE}) unknown`);
    expect(digest.out.match(/^## .*$/gm)).toEqual([
      "## Recorded pending questions",
      "## Unread originals (1)",
      "## Active holds",
    ]);
    expect((await cli(fixture, "nowhere")).code).toBe(EXIT_REFUSED);
    expect((await cli(fixture, "No/where")).code).toBe(EXIT_USAGE);
  });
});
