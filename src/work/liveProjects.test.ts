import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../cli.ts";
import { EXIT_OK, EXIT_REFUSED } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { registerSessions } from "../registry/testRegistry.ts";
import { refusalLine } from "../testCli.ts";
import { workClose, workReady, workTake } from "./live.ts";
import {
  ADDRESSES,
  candidateWorktree,
  commit,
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

describe("projects sharing one checkout", () => {
  function monorepo() {
    const fixture = liveFixture();
    commit(fixture.root, "Add two projects", {
      "projects/alpha/docs/work/al-0001.md": workFile("al-0001", "Alpha item", "approved"),
      "projects/beta/docs/work/be-0001.md": workFile("be-0001", "Beta item", "approved"),
      "coordination-kit.json": `${JSON.stringify({
        projects: {
          alpha: { path: "projects/alpha" },
          beta: { path: "projects/beta" },
          "game-coordinator": { path: ".", short: "coord" },
          [GAME]: {
            defaultRole: "tech",
            name: "Sample",
            short: "sample",
            path: `../${GAME}`,
            roles: ["art", "tech"],
          },
          [KIT]: { path: `../${KIT}`, short: "kit" },
        },
        schema: 4,
      })}\n`,
    });
    return fixture;
  }

  it("selects the project from the working directory and keeps each project's items apart", async () => {
    const fixture = monorepo();
    registerSessions(loadLayout(fixture.root), [
      { conversation: ALPHA, address: "alpha" },
      { conversation: IDS.coordinator.replace(/a0$/u, "b2"), address: "beta" },
    ]);
    const alpha = live(fixture, undefined, join(fixture.root, "projects/alpha/docs"));
    expect(alpha.projects.map(({ id, within }) => [id, within])).toEqual([
      ["alpha", "projects/alpha"],
      ["beta", "projects/beta"],
      ["game-coordinator", ""],
      [GAME, ""],
      [KIT, ""],
    ]);
    const io = liveIo(fixture, join(fixture.root, "projects/alpha"));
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
      project: "alpha",
      owner: "alpha",
      workFile: { path: "projects/alpha/docs/work/al-0001.md" },
    });
    const beta = liveIo(fixture, join(fixture.root, "projects/beta"));
    expect(await main(beta, ["--format=json", "work", "take", "al-0001"])).toBe(EXIT_REFUSED);
    expect(beta.output().err).toBe(
      '{"error":"work-file-missing","reason":"projects/beta/docs/work/al-0001.md is not committed ' +
        'on branch main of project beta; a work file counts once it is committed there"}\n',
    );
    expect(
      (await workTake(alpha, itemOf(alpha, "beta", "be-0001"), { session: "beta" })).project,
    ).toBe("beta");
    commit(fixture.root, "Finish al-0001", {
      "projects/alpha/docs/work/al-0001.md": workFile("al-0001", "Alpha item", "done"),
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
        items: { project: string; id: string; milestone: string }[];
      };
      return items.filter(({ project }) => project !== KIT && project !== GAME);
    };
    expect(await listed()).toEqual([
      expect.objectContaining({ project: "beta", id: "be-0001", milestone: "in-progress" }),
    ]);
    expect(await listed("--state", "closed", "--since", "2026-01-01")).toEqual([
      expect.objectContaining({ project: "alpha", id: "al-0001", milestone: "done" }),
    ]);
  });

  it("reviews a project's work file in its subdirectory", async () => {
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
      { conversation: ALPHA, address: "alpha", harness: "codex" },
    ]);
    const candidate = candidateWorktree(fixture, fixture.root);
    const sha = commit(candidate, "Candidate", { "projects/alpha/change.txt": "candidate diff" });
    const cwd = join(candidate, "projects/alpha");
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

  it("numbers a question's decision line from its project's work file, not the checkout root's", async () => {
    const fixture = monorepo();
    const layout = loadLayout(fixture.root);
    registerSessions(layout, [{ conversation: ALPHA, address: "alpha" }]);
    const run = async (cwd: string, ...argv: string[]) => {
      const io = liveIo(fixture, cwd, ALPHA);
      const exit = await main(io, ["--format=json", ...argv]);
      return { exit, ...io.output() };
    };
    const inAlpha = join(fixture.root, "projects/alpha");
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
    expect(JSON.parse(opened.out).question).toMatchObject({ address: "alpha", work: "al-0001" });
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
    ).toMatchObject({ err: refusalLine("work-project-mismatch"), exit: EXIT_REFUSED });
    // A bare ID outside every project, with several projects, names no item.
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
    ).toMatchObject({ err: refusalLine("work-project-required"), exit: EXIT_REFUSED });
    const answered = await run(fixture.root, "question", "answer", "q-alpha", "--text", "Yes.");
    expect(answered.exit, answered.err).toBe(EXIT_OK);
    // The root has no docs/work/al-0001.md, so a number shows that the project's file was read.
    expect(JSON.parse(answered.out).decisionLine).toMatch(
      /^- D1 \(user, \d{4}-\d{2}-\d{2}; answers q-alpha\): Yes\.$/,
    );
    expect(existsSync(join(fixture.root, "docs/work/al-0001.md"))).toBe(false);
  });
});

describe("work-file owners after a rename", () => {
  it("resolves a committed owner through the journal's renames", async () => {
    const fixture = liveFixture({
      game: { "sg-0003": workFile("sg-0003", "Owned item", "approved", { role: "art" }) },
    });
    const painter = `${GAME}/painter`;
    const run = async (...argv: string[]) => {
      const io = liveIo(fixture, fixture.root);
      const exit = await main(io, ["--format=json", ...argv]);
      return { exit, ...io.output() };
    };
    const renamed = await run("role", "rename", ADDRESSES.art, painter);
    expect(renamed.exit, renamed.err).toBe(EXIT_OK);
    // The rewritten work file is not committed and the configuration records no former name.
    git(fixture.game, "checkout", "--", ".");
    const config = JSON.parse(readFileSync(join(fixture.root, "coordination-kit.json"), "utf8"));
    expect(config).not.toHaveProperty("renamed");
    expect(readFileSync(join(fixture.game, "docs/work/sg-0003.md"), "utf8")).toContain(
      "role: art\n",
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
