import {} from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {} from "../adapters/claude/testFixture.ts";
import {} from "../adapters/shared/wakeFile.ts";
import { main } from "../cli.ts";
import {} from "../commands/args.ts";
import { EXIT_OK, EXIT_REFUSED } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import type {} from "../core/git.ts";
import {} from "../core/testFixtures.ts";
import { registerSessions } from "../registry/testRegistry.ts";
import {} from "../store/db.ts";
import {} from "../store/decisions/questions.ts";
import {} from "../store/messages/testInbox.ts";
import {} from "../store/sessions/identity.ts";
import {} from "../store/testStore.ts";
import {} from "../store/types.ts";
import {} from "./apps.ts";
import { workClose, workReady, workTake } from "./live.ts";
import {
  candidateWorktree,
  commit,
  CREWS,
  GAME,
  git,
  IDS,
  itemOf,
  KIT,
  live,
  liveFixture,
  liveIo,
  refusal,
  REVIEW_POLICY,
  reviewerIo,
  workFile,
} from "./testLive.ts";

const ALPHA = "00000000-0000-4000-8000-0000000000b1";
/** No forge on the remote: no CI to wait for. */
const NO_CI = () => Promise.resolve(undefined);

describe("apps sharing one checkout", () => {
  function monorepo() {
    const fixture = liveFixture();
    commit(fixture.root, "Add two apps", {
      "apps/alpha/docs/work/al-0001.md": workFile("al-0001", "Alpha item", "approved"),
      "apps/beta/docs/work/be-0001.md": workFile("be-0001", "Beta item", "approved"),
      "coordination-kit.json": `${JSON.stringify({
        apps: {
          alpha: { path: "apps/alpha" },
          beta: { path: "apps/beta" },
          "game-coordinator": { path: ".", short: "coord" },
          [GAME]: {
            defaultCrew: "tech",
            name: "Sample",
            short: "sample",
            path: `../${GAME}`,
            crews: ["art", "tech"],
          },
          [KIT]: { path: `../${KIT}`, short: "kit" },
        },
        schema: 3,
      })}\n`,
    });
    return fixture;
  }

  it("selects the app from the working directory and keeps each app's items apart", async () => {
    const fixture = monorepo();
    registerSessions(loadLayout(fixture.root), [
      { conversation: ALPHA, crew: "alpha" },
      { conversation: IDS.coordinator.replace(/a0$/u, "b2"), crew: "beta" },
    ]);
    const alpha = live(fixture, undefined, join(fixture.root, "apps/alpha/docs"));
    expect(alpha.apps.map(({ id, within }) => [id, within])).toEqual([
      ["alpha", "apps/alpha"],
      ["beta", "apps/beta"],
      ["game-coordinator", ""],
      [GAME, ""],
      [KIT, ""],
    ]);
    const io = liveIo(fixture, join(fixture.root, "apps/alpha"));
    const taken = await main(io, [
      "--format=json",
      "work",
      "take",
      "al-0001",
      "--session",
      "alpha",
    ]);
    expect(taken, io.output().err).toBe(EXIT_OK);
    expect(JSON.parse(io.output().out)).toMatchObject({
      app: "alpha",
      owner: "alpha",
      workFile: { path: "apps/alpha/docs/work/al-0001.md" },
    });
    const beta = liveIo(fixture, join(fixture.root, "apps/beta"));
    expect(await main(beta, ["--format=json", "work", "take", "al-0001"])).toBe(EXIT_REFUSED);
    expect(beta.output().err).toBe(
      '{"error":"work-file-missing","reason":"apps/beta/docs/work/al-0001.md is not committed ' +
        'on branch main of app beta; a work file counts once it is committed there"}\n',
    );
    expect((await workTake(alpha, itemOf(alpha, "beta", "be-0001"), { session: "beta" })).app).toBe(
      "beta",
    );
    commit(fixture.root, "Finish al-0001", {
      "apps/alpha/docs/work/al-0001.md": workFile("al-0001", "Alpha item", "done"),
    });
    const closed = await workClose(alpha, itemOf(alpha, "alpha", "al-0001"), NO_CI);
    expect(closed.record).toMatchObject({ repository: "alpha", state: "finished" });
    const listed = async (...argv: string[]) => {
      const io = liveIo(fixture, fixture.root);
      expect(
        await main(io, ["--format=json", "work", "list", "--all", ...argv]),
        io.output().err,
      ).toBe(EXIT_OK);
      const { items } = JSON.parse(io.output().out) as {
        items: { app: string; id: string; milestone: string }[];
      };
      return items.filter(({ app }) => app !== KIT && app !== GAME);
    };
    expect(await listed()).toEqual([
      expect.objectContaining({ app: "beta", id: "be-0001", milestone: "in-progress" }),
    ]);
    expect(await listed("--state", "closed", "--since", "2026-01-01")).toEqual([
      expect.objectContaining({ app: "alpha", id: "al-0001", milestone: "done" }),
    ]);
  });

  it("reviews an app's work file in its subdirectory", async () => {
    const fixture = monorepo();
    const config = JSON.parse(readFileSync(join(fixture.root, "coordination-kit.json"), "utf8"));
    commit(fixture.root, "Enable review", {
      ...REVIEW_POLICY,
      "coordination-kit.json": `${JSON.stringify({
        ...config,
        review: JSON.parse(REVIEW_POLICY["coordination-kit.json"]).review,
      })}\n`,
    });
    registerSessions(loadLayout(fixture.root), [
      { conversation: ALPHA, crew: "alpha", harness: "codex" },
    ]);
    const candidate = candidateWorktree(fixture, fixture.root);
    const sha = commit(candidate, "Candidate", { "apps/alpha/change.txt": "candidate diff" });
    const cwd = join(candidate, "apps/alpha");
    const alpha = live(fixture, undefined, cwd);
    const item = itemOf(alpha, "alpha", "al-0001");
    await workTake(alpha, item, { session: "alpha" });
    expect(await refusal(() => workReady(alpha, item))).toBe("ai-review-required");
    const io = reviewerIo(fixture, cwd, "Alpha item");
    expect(await main(io, ["--format=json", "work", "review", "al-0001"]), io.output().err).toBe(
      EXIT_OK,
    );
    expect(JSON.parse(io.output().out)).toMatchObject({ sha, status: "passed" });
    expect((await workReady(alpha, item)).record.state).toBe("ready");
  });

  it("numbers a question's decision line from its app's work file, not the checkout root's", async () => {
    const fixture = monorepo();
    const layout = loadLayout(fixture.root);
    registerSessions(layout, [{ conversation: ALPHA, crew: "alpha" }]);
    const run = async (cwd: string, ...argv: string[]) => {
      const io = liveIo(fixture, cwd, ALPHA);
      const exit = await main(io, ["--format=json", ...argv]);
      return { exit, ...io.output() };
    };
    const inAlpha = join(fixture.root, "apps/alpha");
    const opened = await run(
      inAlpha,
      "question",
      "open",
      "q-alpha",
      "--title",
      "Pick?",
      "--work",
      "al-0001",
    );
    expect(opened.exit, opened.err).toBe(EXIT_OK);
    expect(JSON.parse(opened.out).question).toMatchObject({ crew: "alpha", work: "al-0001" });
    expect(
      await run(
        inAlpha,
        "question",
        "open",
        "q-beta",
        "--title",
        "Pick?",
        "--work",
        "beta:be-0001",
      ),
    ).toMatchObject({ err: '{"error":"work-app-mismatch"}\n', exit: EXIT_REFUSED });
    // A bare ID outside every app, with several apps, names no item.
    expect(
      await run(
        fixture.base,
        "question",
        "open",
        "q-none",
        "--title",
        "Pick?",
        "--work",
        "al-0001",
      ),
    ).toMatchObject({ err: '{"error":"work-app-required"}\n', exit: EXIT_REFUSED });
    const answered = await run(fixture.root, "question", "answer", "q-alpha", "--text", "Yes.");
    expect(answered.exit, answered.err).toBe(EXIT_OK);
    // The root has no docs/work/al-0001.md, so a number shows that the app's file was read.
    expect(JSON.parse(answered.out).decisionLine).toMatch(
      /^- D1 \(user, \d{4}-\d{2}-\d{2}; answers q-alpha\): Yes\.$/,
    );
    expect(existsSync(join(fixture.root, "docs/work/al-0001.md"))).toBe(false);
  });
});

describe("work-file owners after a rename", () => {
  it("resolves a committed owner through the journal's renames", async () => {
    const fixture = liveFixture({
      game: { "sg-0003": workFile("sg-0003", "Owned item", "approved", { owner: CREWS.art }) },
    });
    const painter = `${GAME}/painter`;
    const run = async (...argv: string[]) => {
      const io = liveIo(fixture, fixture.root);
      const exit = await main(io, ["--format=json", ...argv]);
      return { exit, ...io.output() };
    };
    const renamed = await run("crew", "rename", CREWS.art, painter);
    expect(renamed.exit, renamed.err).toBe(EXIT_OK);
    // The rewritten work file is not committed and the configuration records no former name.
    git(fixture.game, "checkout", "--", ".");
    const config = JSON.parse(readFileSync(join(fixture.root, "coordination-kit.json"), "utf8"));
    expect(config).not.toHaveProperty("renamed");
    expect(readFileSync(join(fixture.game, "docs/work/sg-0003.md"), "utf8")).toContain(
      `crew: ${CREWS.art}\n`,
    );

    const listed = await run("work", "list", "--all");
    expect(listed.exit, listed.err).toBe(EXIT_OK);
    expect(JSON.parse(listed.out).items).toMatchObject([{ id: "sg-0003", owner: painter }]);
    const shown = await run("work", "show", `${GAME}:sg-0003`);
    expect(shown.exit, shown.err).toBe(EXIT_OK);
    expect(JSON.parse(shown.out)).toMatchObject({ owner: painter });
    const checked = await run("check", GAME);
    expect(checked.out).not.toContain("owner must name");
  });
});
