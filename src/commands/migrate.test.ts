import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../cli.ts";
import { EXIT_OK, EXIT_REFUSED } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { TEST_CLOCK, TEST_CONTEXT } from "../core/testFixtures.ts";
import { readRegistry, renameRegistry } from "../registry/store.ts";
import { Store } from "../store/db.ts";
import { COORDINATOR, storeFixture } from "../store/testStore.ts";

const OLD = "game-coordinator";
const NEW = "games-workspace";

/** A workspace a Coordination Kit 20.4 `rename game-coordinator games-workspace` left behind. */
function legacyWorkspace(review: object = {}) {
  const fixture = storeFixture();
  const { layout, root } = fixture;
  const store = Store.forLayout(TEST_CONTEXT, layout);
  try {
    store.append({
      actor: { nativeId: COORDINATOR, role: OLD },
      key: "hold.set:c-1",
      kind: "hold.set",
      payload: { id: "c-1", reason: "Paused", role: OLD, scope: `work:${OLD}:gc-0001` },
    });
  } finally {
    store.close();
  }
  const configFile = join(root, "coordination-kit.json");
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  const { [OLD]: entry, ...apps } = config.apps;
  const legacy = {
    ...config,
    apps: { ...apps, [NEW]: entry },
    renamed: { [OLD]: NEW },
    ...review,
  };
  writeFileSync(configFile, `${JSON.stringify(legacy, null, 2)}\n`);
  const renamed = loadLayout(root);
  renameRegistry(TEST_CLOCK, renamed, undefined, {
    app: (name) => (name === OLD ? NEW : name),
    role: (name) => (name === OLD ? NEW : name),
  });
  mkdirSync(join(layout.handoffsDir, OLD), { recursive: true });
  writeFileSync(join(layout.handoffsDir, OLD, "current.md"), "State.\n");
  mkdirSync(join(root, "docs", "work"), { recursive: true });
  const workFile = join(root, "docs", "work", "gc-0001.md");
  writeFileSync(
    workFile,
    `---\nid: gc-0001\ntitle: Coordinate\nstatus: approved\ndesign: coordination\nowner: ${OLD}\n---\n`,
  );
  const run = async (env: NodeJS.ProcessEnv = {}) => {
    let out = "";
    let err = "";
    const code = await main(
      {
        cwd: root,
        env: { ...env, PATH: process.env.PATH },
        err: (text) => (err += text),
        out: (text) => (out += text),
      },
      ["--root", root, "migrate"],
    );
    return { code, err, json: code === EXIT_OK ? JSON.parse(out) : null };
  };
  const read = <T>(body: (store: Store) => T): T => {
    const opened = Store.forLayout(TEST_CONTEXT, loadLayout(root));
    try {
      return body(opened);
    } finally {
      opened.close();
    }
  };
  return { ...fixture, configFile, read, run, workFile };
}

const REVIEW = {
  review: [
    {
      blockOnFail: true,
      maxRounds: 2,
      reviewers: [
        {
          model: { claude: "opus" },
          name: "correctness",
          skill: "global:coordination-work-review",
        },
        { model: { claude: "opus" }, name: "security", skill: "skills/security-review/SKILL.md" },
      ],
      runByDefault: true,
      type: "ai",
    },
  ],
};

describe("migrate", () => {
  it("applies a renamed entry, converts global skills and changes nothing the second time", async () => {
    const { configFile, layout, read, run, workFile } = legacyWorkspace(REVIEW);
    read((store) => {
      expect(store.index.get("holds", ["c-1"])).toMatchObject({ role: NEW });
    });

    const migrated = await run();
    expect(migrated.code, migrated.err).toBe(EXIT_OK);
    expect(migrated.json).toMatchObject({
      changed: true,
      moved: [{ from: join(layout.handoffsDir, OLD), to: join(layout.handoffsDir, NEW) }],
      renamed: [{ from: OLD, kind: "app", to: NEW }],
      skills: [{ from: "global:coordination-work-review", to: "coordination-work-review" }],
      workFiles: [{ from: OLD, path: workFile, to: NEW }],
    });
    const config = JSON.parse(readFileSync(configFile, "utf8"));
    expect(config).not.toHaveProperty("renamed");
    expect(config.review[0].reviewers.map(({ skill }: { skill: string }) => skill)).toEqual([
      "coordination-work-review",
      "skills/security-review/SKILL.md",
    ]);
    expect(readFileSync(workFile, "utf8")).toContain(`owner: ${NEW}\n`);
    expect(existsSync(join(layout.handoffsDir, NEW, "current.md"))).toBe(true);
    expect(readRegistry(loadLayout(layout.root)).roles).toHaveProperty(NEW);
    // History reads under the current name from the journal alone.
    read((store) => {
      expect(store.renameSteps()).toEqual([{ from: OLD, kind: "app", to: NEW }]);
      expect(store.index.get("holds", ["c-1"])).toMatchObject({
        role: NEW,
        scope: `work:${NEW}:gc-0001`,
      });
    });

    const before = readFileSync(configFile, "utf8");
    const again = await run();
    expect(again.code, again.err).toBe(EXIT_OK);
    expect(again.json).toMatchObject({
      changed: false,
      moved: [],
      renamed: [],
      skills: [],
      workFiles: [],
    });
    expect(readFileSync(configFile, "utf8")).toBe(before);
    read((store) => expect(store.renameSteps()).toHaveLength(1));
  });

  it("refuses an entry it cannot apply and writes nothing", async () => {
    const { configFile, layout, read, run } = legacyWorkspace();
    mkdirSync(join(layout.handoffsDir, NEW));
    const before = readFileSync(configFile, "utf8");
    const refused = await run();
    expect(refused).toMatchObject({
      code: EXIT_REFUSED,
      err:
        '{"error":"migrate-unresolved","reason":"handoff checkpoints exist under both ' +
        `${OLD} and ${NEW}"}\n`,
    });
    expect(readFileSync(configFile, "utf8")).toBe(before);
    expect(existsSync(join(layout.handoffsDir, OLD, "current.md"))).toBe(true);
    read((store) => expect(store.renameSteps()).toEqual([]));
  });

  it("refuses a global skill without a slug form", async () => {
    const review = structuredClone(REVIEW);
    review.review[0]!.reviewers[0]!.skill = "global:work.review";
    const { configFile, run } = legacyWorkspace(review);
    const refused = await run();
    expect(refused.code).toBe(EXIT_REFUSED);
    expect(JSON.parse(refused.err)).toEqual({
      error: "migrate-unresolved",
      reason: `${realpathSync(configFile)}: global skill work.review has no slug form`,
    });
  });

  it("refuses a session of another app", async () => {
    const { run } = legacyWorkspace();
    const refused = await run({ CLAUDE_CODE_SESSION_ID: "00000000-0000-4000-8000-0000000000c2" });
    expect(refused).toMatchObject({
      code: EXIT_REFUSED,
      err: `{"error":"migrate-not-authorized","reason":"run as the operator or a session of ${NEW}"}\n`,
    });
  });
});
