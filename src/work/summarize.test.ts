import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../cli.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { writeLink } from "../core/configuration/workspaceLink.ts";
import { TEST_CONTEXT } from "../core/testFixtures.ts";
import { collectInventory } from "../status/inventory.ts";
import { Store } from "../store/db.ts";
import { finishWork } from "../store/work-records/work.ts";
import { formatCovers, parseCovers } from "../workfiles/summaries.ts";
import { workTake } from "./live.ts";
import {
  candidateWorktree,
  commit,
  git,
  IDS,
  itemOf,
  KIT,
  live,
  liveFixture,
  liveIo,
  workFile,
} from "./testLive.ts";

type Fixture = ReturnType<typeof liveFixture>;

const DOC = (id: string) => `docs/work/${id}.md`;

async function run(fixture: Fixture, ...args: string[]) {
  const io = liveIo(fixture, fixture.kit);
  const code = await main(io, ["--format=json", "summary", ...args]);
  const { err, out } = io.output();
  return { code, err, json: out === "" ? null : (JSON.parse(out) as Record<string, unknown>) };
}

async function text(fixture: Fixture, ...args: string[]) {
  const io = liveIo(fixture, fixture.kit);
  const code = await main(io, ["summary", ...args]);
  return { code, out: io.output().out };
}

/** sk-0003 closed first, then sk-0001 and sk-0002; sk-0004 stays open. */
function closedFixture(extra: Record<string, string> = {}): Fixture {
  const fixture = liveFixture({
    kit: Object.fromEntries(
      ["sk-0001", "sk-0002", "sk-0003", "sk-0004"].map((id) => [id, workFile(id, id, "approved")]),
    ),
  });
  commit(fixture.kit, "Close the third", {
    [DOC("sk-0003")]: workFile("sk-0003", "Third", "done"),
  });
  commit(fixture.kit, "Close the first", {
    [DOC("sk-0001")]: workFile("sk-0001", "First", "done"),
  });
  // The merge commit itself closes the second.
  git(fixture.kit, "checkout", "-q", "-b", "side");
  commit(fixture.kit, "Work on a branch", { "side.txt": "Side\n" });
  git(fixture.kit, "checkout", "-q", "main");
  git(fixture.kit, "merge", "-q", "--no-ff", "--no-commit", "side");
  commit(fixture.kit, "Merge and close the second", {
    [DOC("sk-0002")]: workFile("sk-0002", "Second", "cancelled"),
    ...extra,
  });
  // A later edit that keeps the status does not change when the item closed.
  commit(fixture.kit, "Edit the third", {
    [DOC("sk-0003")]: `${workFile("sk-0003", "Third", "done")}\nMore.\n`,
  });
  return fixture;
}

const summary = (body = "- A rule (sk-0001, sk-0002, sk-0003).\n") =>
  `---\ntitle: Rules\nread-when: You change a rule\n---\n\n## Decisions\n\n${body}`;
const index = (covers: string) =>
  `---\ncovers: ${covers}\n---\n\n# Summaries\n\n- [Rules](rules.md): you change a rule\n`;

function summarized(fixture: Fixture, covers: string, more: Record<string, string> = {}): void {
  commit(fixture.kit, "Summarize", {
    "docs/summaries/README.md": index(covers),
    "docs/summaries/rules.md": summary(),
    ...more,
  });
}

const nothingToClose = (fixture: Fixture) =>
  `Nothing to close for sample-kit: ${realpathSync(fixture.kit)}/docs/summaries/README.md ` +
  "covers no work file that still exists\n";

const ids = (json: Record<string, unknown> | null) =>
  (json!.docs as { id: string }[]).map(({ id }) => id);

describe("covers", () => {
  it("lists work IDs as ranges that read back", () => {
    const covers = formatCovers(["ck-0010", "ck-0002", "ck-0001", "ac-0003", "ck-0009", "ck-0003"]);
    expect(covers).toBe("ac-0003, ck-0001 to ck-0003, ck-0009 to ck-0010");
    expect(formatCovers(parseCovers(`---\ncovers: ${covers}\n---\n`)!)).toBe(covers);
    for (const bad of [
      "ck-0003 to ck-0001",
      "ck-0001 to ac-0002",
      "ck-1",
      "ck-0001,",
      "",
      "ck-0001 to ck-100001",
    ]) {
      expect(parseCovers(`---\ncovers: ${bad}\n---\n`), bad).toBeNull();
    }
  });
});

/** A `summary start` of its own: without the index that an earlier one wrote. */
async function start(fixture: Fixture, ...args: string[]) {
  rmSync(join(fixture.kit, "docs/summaries"), { force: true, recursive: true });
  return run(fixture, "start", ...args);
}

describe("summary start and close", () => {
  it("finds when an item closed in a folder whose name Git decorates", async () => {
    const fixture = liveFixture();
    const folder = 'apps/Internal "Tools" é';
    const file = `${folder}/${DOC("sk-0001")}`;
    commit(fixture.kit, "Add", { [file]: workFile("sk-0001", "First", "approved") });
    commit(fixture.kit, "Close", { [file]: workFile("sk-0001", "First", "done") });
    const config = join(fixture.root, "coordination-kit.json");
    const text = readFileSync(config, "utf8");
    writeFileSync(config, text.replace(`"../${KIT}"`, JSON.stringify(`../${KIT}/${folder}`)));
    expect(await run(fixture, "start", KIT, "--before", "2000-01-01")).toMatchObject({
      code: EXIT_OK,
      json: { docs: [], firstClosedAt: expect.any(String), remaining: 1 },
    });
  });

  it("selects no file by date when Git does not show when it closed", async () => {
    const fixture = liveFixture({ kit: { "sk-0001": workFile("sk-0001", "First", "done") } });
    git(fixture.kit, "config", "log.showRoot", "false");
    expect(ids((await start(fixture, "--before", "2100-01-01")).json)).toEqual([]);
    expect(ids((await start(fixture, "--limit", "1")).json)).toEqual(["sk-0001"]);
  });

  it("selects closed work files in closing order by count or date", async () => {
    const fixture = closedFixture();
    const one = await start(fixture, "--limit", "1");
    expect(one).toMatchObject({
      code: EXIT_OK,
      json: {
        project: KIT,
        resumed: false,
        limits: { maxFileKB: 10, maxTotalKB: 100 },
        remaining: 2,
      },
    });
    expect(ids(one.json)).toEqual(["sk-0003"]);
    const written = readFileSync(join(fixture.kit, "docs/summaries/README.md"), "utf8");
    expect(written).toBe("---\ncovers: sk-0003\n---\n\n# Summaries\n");
    // Until summary close, a start resumes with the same files, whatever it selects.
    const resumed = (await run(fixture, "start", "--limit", "100")).json;
    expect(ids(resumed)).toEqual(["sk-0003"]);
    expect(resumed).toMatchObject({ remaining: 2, resumed: true });
    expect(ids((await start(fixture, "--limit", "2")).json)).toEqual(["sk-0003", "sk-0001"]);
    const all = (await start(fixture, "--limit", "100")).json;
    expect(ids(all)).toEqual(["sk-0003", "sk-0001", "sk-0002"]);
    const closings = (all!.docs as { closedAt: string | null }[]).map(({ closedAt }) => closedAt);
    expect(closings).not.toContain(null);
    // An item that closed at the cutoff itself stays, and selecting nothing writes nothing.
    rmSync(join(fixture.kit, "docs/summaries"), { recursive: true });
    expect((await text(fixture, "start", "--before", closings[0]!)).out).toBe(
      "No closed work files of sample-kit to summarize\n" +
        `Closed work files that stay: 3; the first closed on ${closings[0]!.slice(0, 10)}\n`,
    );
    expect(existsSync(join(fixture.kit, "docs/summaries"))).toBe(false);
    expect(await text(fixture, "close")).toEqual({ code: EXIT_OK, out: nothingToClose(fixture) });
    expect(ids((await start(fixture, "--before", "2100-01-01")).json)).toHaveLength(3);
    for (const args of [
      [],
      ["--limit", "0"],
      ["--limit", "50%"],
      ["--limit", "1", "--before", "2100-01-01"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await run(fixture, "start", ...args)).code, args.join(" ")).toBe(EXIT_USAGE);
    }
    await start(fixture, "--limit", "2");
    const { out } = await text(fixture, "start", "--limit", "2", KIT);
    expect(out).toMatch(
      /^Resuming [^\n]+\nTo drop a work file [^\n]+; delete the index, not the work file, /u,
    );
    expect(out).toContain("2 closed work files of sample-kit to summarize");
    // What the agent is told comes last.
    expect(out).toMatch(
      /\nNext: summary close sample-kit, [^\n]+\n\nFor agents:\nWork files record /u,
    );
    // An item that reopened counts from its last close.
    for (const status of ["approved", "done"]) {
      commit(fixture.kit, "Reopen, then close", {
        [DOC("sk-0003")]: workFile("sk-0003", "Third", status),
      });
    }
    expect(ids((await start(fixture, "--limit", "100")).json)).toEqual([
      "sk-0001",
      "sk-0002",
      "sk-0003",
    ]);
  });

  it("names the files that cite a listed one and closed later or are open", async () => {
    const fixture = closedFixture();
    const cites = (id: string, status: string, ...cited: string[]) => ({
      [DOC(id)]: `${workFile(id, id, status)}\nSee ${cited.join(", ")}.\n`,
    });
    // sk-0003 closed first, so what it says of sk-0001 is older; sk-0001 naming itself is no news.
    commit(fixture.kit, "Cite", {
      ...cites("sk-0001", "done", "sk-0001", "sk-0003"),
      ...cites("sk-0003", "done", "sk-0001"),
      ...cites("sk-0004", "approved", "sk-0001", "sk-0003"),
    });
    expect((await start(fixture, "--limit", "2")).json!.docs).toMatchObject([
      { id: "sk-0003", namedBy: ["sk-0001", "sk-0004"] },
      { id: "sk-0001", namedBy: ["sk-0004"] },
    ]);
    const { out } = await text(fixture, "start", "--limit", "2");
    expect(out).toContain("sk-0003 (named later by sample-kit:sk-0001, sample-kit:sk-0004)\n");
  });

  it("closes a second run after a relink and a formatter, but not after an edit", async () => {
    const fixture = closedFixture();
    // Without a final newline, which the text read from Git has.
    commit(fixture.kit, "Link", {
      [DOC("sk-0002")]:
        `${workFile("sk-0002", "Second", "cancelled")}\n[sk-0003](sk-0003.md), [old](sk-0001.md): ` +
        "keep 5.\n\n| Link | Note |\n| --- | --- |\n| [it](sk-0003.md) | a |",
    });
    const file = join(fixture.kit, DOC("sk-0002"));
    await run(fixture, "start", "--limit", "2");
    writeFileSync(join(fixture.kit, "docs/summaries/rules.md"), summary("- A rule (sk-0003).\n"));
    expect((await run(fixture, "close", "--uncited", "sk-0001")).json).toMatchObject({
      deleted: ["sk-0001", "sk-0003"],
      relinked: [DOC("sk-0002")],
    });
    const relinked = readFileSync(file, "utf8");
    expect(relinked).toContain("[sk-0003 (Rules)](../summaries/rules.md), old (sk-0001): keep 5.");
    const formatted = relinked.replace("| --- |", "| ------------------------- |");
    await run(fixture, "start", "--limit", "1");
    writeFileSync(file, formatted.replace("keep 5", "keep 9"));
    const close = () => run(fixture, "close", "--uncited", "sk-0002");
    expect((await close()).json).toMatchObject({
      deleted: [],
      problems: [{ code: "summarized-uncommitted", path: DOC("sk-0002") }],
    });
    writeFileSync(file, formatted);
    expect((await close()).json).toMatchObject({ deleted: ["sk-0002"], problems: [] });
  });

  it("marks a listed file that another supersedes, once", async () => {
    const fixture = closedFixture();
    commit(fixture.kit, "Supersede", {
      [DOC("sk-0004")]: workFile("sk-0004", "Fourth", "approved", { supersedes: ["sk-0003"] }),
    });
    expect((await start(fixture, "--limit", "1")).json!.docs).toMatchObject([
      { id: "sk-0003", supersededBy: ["sk-0004"] },
    ]);
    const { out } = await text(fixture, "start", "--limit", "1");
    expect(out).toContain("Third (superseded by sample-kit:sk-0004)\n");
  });

  it("takes at most 80 KB in one run and leaves the rest for the next", async () => {
    const fixture = closedFixture();
    const big = (id: string, kilobytes: number) => ({
      [DOC(id)]: `${workFile(id, id, "done")}\n${"x".repeat(kilobytes * 1024)}\n`,
    });
    commit(fixture.kit, "Grow", { ...big("sk-0003", 90), ...big("sk-0001", 50) });
    // The first file alone exceeds a run and is still taken.
    const first = (await start(fixture, "--before", "2100-01-01")).json;
    expect(ids(first)).toEqual(["sk-0003"]);
    expect(first).toMatchObject({ postponed: 2, remaining: 2 });
    // The selection is not recorded, so a resumed run cannot say what is left of it.
    const resumed = (await run(fixture, "start", "--limit", "1")).json;
    expect(resumed).toMatchObject({ postponed: null, remaining: 2, resumed: true });
    rmSync(join(fixture.kit, "docs/summaries"), { recursive: true });
    expect((await text(fixture, "start", "--limit", "3")).out).toContain(
      "Left for the next run: 2. After summary close, run summary start sample-kit --limit 2;",
    );
    // Without a commit in between, the next run takes the others.
    writeFileSync(join(fixture.kit, "docs/summaries/rules.md"), summary("- A rule (sk-0003).\n"));
    expect((await run(fixture, "close")).json).toMatchObject({ deleted: ["sk-0003"] });
    const next = (await run(fixture, "start", "--before", "2100-01-01")).json;
    expect(ids(next)).toEqual(["sk-0001", "sk-0002"]);
    expect(next).toMatchObject({ postponed: 0, remaining: 0, resumed: false });
  });

  it("warns at the start about a docs index that does not link the summaries", async () => {
    const fixture = closedFixture({ "docs/README.md": "# Docs\n" });
    const warning = { code: "summary-unlisted", path: "docs/README.md" };
    expect((await start(fixture, "--limit", "1")).json!.warnings).toMatchObject([warning]);
    writeFileSync(join(fixture.kit, "docs/README.md"), "[Summaries](summaries/README.md)\n");
    expect((await start(fixture, "--limit", "1")).json!.warnings).toEqual([]);
  });

  it("deletes the covered files and keeps their IDs taken", async () => {
    const fixture = closedFixture();
    summarized(fixture, "sk-0001, sk-0003");
    expect(await run(fixture, "close", KIT)).toMatchObject({
      code: EXIT_OK,
      json: { deleted: ["sk-0001", "sk-0003"], problems: [] },
    });
    expect(existsSync(join(fixture.kit, DOC("sk-0003")))).toBe(false);
    expect(existsSync(join(fixture.kit, DOC("sk-0002")))).toBe(true);
    // The deletions are not committed yet.
    expect(await text(fixture, "close")).toEqual({ code: EXIT_OK, out: nothingToClose(fixture) });
    commit(fixture.kit, "Delete the summarized files", {});
    const refused = async (...args: string[]) => {
      const io = liveIo(fixture, fixture.kit);
      expect(await main(io, args)).toBe(EXIT_REFUSED);
      return io.output().err;
    };
    expect(await refused("work", "take", "sk-0003")).toMatch(
      /docs\/summaries .* covers this work.*work-file-missing/u,
    );
    // The next run keeps what is covered, and no new item reuses a covered ID.
    expect((await run(fixture, "start", "--limit", "100")).json).toMatchObject({
      docs: [{ id: "sk-0002" }],
      summaryBytes: Buffer.byteLength(summary()),
    });
    expect(readFileSync(join(fixture.kit, "docs/summaries/README.md"), "utf8")).toBe(
      "---\ncovers: sk-0001 to sk-0003\n---\n\n# Summaries\n\n" +
        "Each link says when to read it.\n\n- [Rules](rules.md): You change a rule\n",
    );
    expect(
      await refused("work", "new", "sk-0003", "--title", "Again", "--scope", "Reuse."),
    ).toContain("work-exists");
  });

  it("treats the store records of summarized work as over once its files are gone", async () => {
    const fixture = closedFixture();
    const kit = live(fixture, IDS.kit, fixture.kit);
    // Another clone closed and summarized sk-0004, which this store still tracks.
    await workTake(kit, itemOf(kit, KIT, "sk-0004"));
    const store = Store.forLayout(TEST_CONTEXT, loadLayout(fixture.root));
    finishWork(
      store,
      { conversation: IDS.kit, address: KIT },
      { owner: KIT, ref: { id: "sk-0003", repository: KIT } },
    );
    store.close();
    commit(fixture.kit, "Delete", { [DOC("sk-0003")]: null, [DOC("sk-0004")]: null });
    const listed = () =>
      collectInventory(kit.git, fixture.root)
        .items.filter(({ project }) => project === KIT)
        .map(({ id, milestone }) => `${id} ${milestone}`);
    const remove = async () => {
      const io = liveIo(fixture, fixture.root);
      return { code: await main(io, ["project", "remove", KIT]), err: io.output().err };
    };
    expect(listed()).toContain("sk-0004 in-progress");
    expect((await remove()).err).toContain("sk-0004");
    summarized(fixture, "sk-0003 to sk-0004", {
      "docs/summaries/rules.md": summary("- A rule (sk-0003).\n"),
    });
    expect(listed()).toEqual(["sk-0001 done", "sk-0002 cancelled"]);
    expect(await text(fixture, "close")).toEqual({ code: EXIT_OK, out: nothingToClose(fixture) });
    expect(await remove()).toEqual({ code: EXIT_OK, err: "" });
  });

  it("deletes nothing while a problem remains and names each one", async () => {
    const fixture = closedFixture({
      "docs/guide.md":
        `See [it](work/sk-0003.md#scope), [kept](work/sk-0002.md) and ` +
        `[web](https://example.invalid/x/blob/main/${DOC("sk-0003")}).\n`,
    });
    const config = JSON.parse(
      readFileSync(join(fixture.root, "coordination-kit.json"), "utf8"),
    ) as {
      projects: Record<string, object>;
    };
    config.projects[KIT] = { ...config.projects[KIT], summaries: { maxFileKB: 1, maxTotalKB: 1 } };
    commit(fixture.root, "Lower the limits", { "coordination-kit.json": JSON.stringify(config) });
    summarized(fixture, "sk-0001, sk-0003 to sk-0004", {
      "docs/summaries/extra.md": "No front matter.\n",
      "docs/summaries/rules.md": summary(`- ${"Long. ".repeat(200)}(sk-0002, sk-0003)\n`),
    });
    git(fixture.kit, "rm", "-q", "--cached", DOC("sk-0001"));
    git(fixture.kit, "commit", "-qm", "Untrack");
    appendFileSync(join(fixture.kit, DOC("sk-0003")), "\nNot committed.\n");
    const result = await run(fixture, "close");
    expect(result.code).toBe(EXIT_INVALID);
    expect(result.json).toMatchObject({ deleted: [] });
    const problems = result.json!.problems as { code: string; path: string; line?: number }[];
    expect(problems.map(({ code, path }) => `${code} ${path}`).sort()).toEqual([
      "summaries-too-large docs/summaries",
      `summarized-open ${DOC("sk-0004")}`,
      "summarized-uncited docs/summaries",
      `summarized-uncommitted ${DOC("sk-0001")}`,
      `summarized-uncommitted ${DOC("sk-0003")}`,
      "summary-invalid docs/summaries/extra.md",
      "summary-too-large docs/summaries/rules.md",
    ]);
    expect(readFileSync(join(fixture.kit, "docs/guide.md"), "utf8")).toContain("sk-0003.md#scope");
    expect(existsSync(join(fixture.kit, DOC("sk-0003")))).toBe(true);
    expect((await text(fixture, "close")).out).toContain("nothing was deleted");
  });

  it("keeps the repository URLs in a fork that has the original as a second remote", async () => {
    const guide = ["me", "team"]
      .map(
        (owner) => `[${owner}](https://example.invalid/${owner}/x/blob/main/${DOC("sk-0003")})\n`,
      )
      .join("");
    const fixture = closedFixture({ "docs/guide.md": `${guide}[own](work/sk-0003.md)\n` });
    git(fixture.kit, "remote", "add", "origin", "git@example.invalid:me/x.git");
    git(fixture.kit, "remote", "add", "upstream", "https://example.invalid/team/x.git");
    summarized(fixture, "sk-0003");
    expect((await run(fixture, "close")).json).toMatchObject({ deleted: ["sk-0003"] });
    expect(readFileSync(join(fixture.kit, "docs/guide.md"), "utf8")).toBe(
      `${guide}[own](summaries/rules.md)\n`,
    );
  });

  it("writes the index and replaces the links to deleted files", async () => {
    const web = "https://example.invalid/team/x/blob/main/docs";
    const other = `[other](${web.replace("/x/", "/x-tools/")}/work/sk-0003.md)`;
    const fixture = closedFixture({
      "docs/guide.md":
        "See [the rule](work/sk-0003.md#scope), [sk-0001](work/sk-0001.md), [old](./work/sk-0001.md) " +
        `and [web](${web}/work/sk-0003.md), [sk-0003](work/sk-0003.md), ` +
        `[then](${web.replace("main", "2d6053a")}/work/sk-0003.md), ${other}.\n\n` +
        "[cited]: work/sk-0003.md\n[uncited]: work/sk-0001.md\n",
    });
    git(fixture.kit, "remote", "add", "origin", "git@example.invalid:team/x.git");
    await run(fixture, "start", "--limit", "2");
    const file = join(fixture.kit, "docs/summaries/rules.md");
    writeFileSync(file, summary("- A rule ([sk-0003](../work/sk-0003.md)).\n"));
    const refused = await run(fixture, "close");
    expect(refused).toMatchObject({ code: EXIT_INVALID, json: { deleted: [], relinked: [] } });
    expect(refused.json!.problems).toMatchObject([
      { code: "summarized-uncited", message: expect.stringContaining('--uncited "sk-0001"') },
    ]);
    expect((await run(fixture, "close", "--uncited", "sk-1")).code).toBe(EXIT_USAGE);
    expect((await run(fixture, "close", "--uncited", "sk-0001")).json).toMatchObject({
      deleted: ["sk-0001", "sk-0003"],
      problems: [],
      relinked: ["docs/guide.md", "docs/summaries/rules.md"],
    });
    expect(readFileSync(join(fixture.kit, "docs/guide.md"), "utf8")).toBe(
      "See [the rule](summaries/rules.md), sk-0001, old (sk-0001) " +
        `and [web](${web}/summaries/rules.md), [sk-0003 (Rules)](summaries/rules.md), ` +
        `[then](${web.replace("main", "2d6053a")}/work/sk-0003.md), ${other}.\n\n` +
        "[cited]: summaries/rules.md\n[uncited]: summaries/README.md\n",
    );
    expect(readFileSync(file, "utf8")).toContain("- A rule (sk-0003).\n");
    expect(readFileSync(join(fixture.kit, "docs/summaries/README.md"), "utf8")).toContain(
      "\n- [Rules](rules.md): You change a rule\n",
    );
  });

  it.each([
    ["## Notes\n\n- A rule (sk-0003).\n", "its sections must be"],
    ["## Limits\n\n- A gap (sk-0003).\n\n## Decisions\n\n- A rule (sk-0003).\n", "in this order"],
    ["## Decisions\n\n- A rule (sk-0003).\n\n## Limits\n", "Limits is empty"],
    ["## Decisions\n\n- A rule (sk-0003).\n- Bare.\n", "cites neither a work ID nor a link: Bare."],
    [
      "## Decisions\n\n- A rule ([code](../gone.md)).\n",
      "links to ../gone.md, which does not exist",
    ],
  ])("reports a summary whose body departs from the format: %j", async (body, message) => {
    const fixture = closedFixture();
    summarized(fixture, "sk-0003", {
      "docs/summaries/rules.md": summary().replace(/## Decisions[\s\S]*/u, body),
    });
    expect((await run(fixture, "close", "--uncited", "sk-0001 to sk-0003")).json).toMatchObject({
      problems: [{ code: "summary-invalid", message: expect.stringContaining(message) }],
    });
  });

  it("reports a file name that is not the title and a docs index without the summaries", async () => {
    const fixture = closedFixture({ "docs/README.md": "# Docs\n" });
    commit(fixture.kit, "Summarize", {
      "docs/summaries/README.md": index("sk-0003"),
      "docs/summaries/other.md": summary(),
    });
    expect((await run(fixture, "close")).json!.problems).toMatchObject([
      { code: "summary-unlisted", path: "docs/README.md" },
      { code: "summary-invalid", message: "its title gives the file name rules.md" },
    ]);
  });

  it("leaves out a file the store still tracks, and one that supersedes such an item", async () => {
    const fixture = closedFixture();
    const kit = live(fixture, IDS.kit, fixture.kit);
    await workTake(kit, itemOf(kit, KIT, "sk-0004"));
    // work close refuses sk-0004 without the file that supersedes it.
    commit(fixture.kit, "Supersede", {
      [DOC("sk-0002")]: workFile("sk-0002", "Second", "done", { supersedes: "sk-0004" }),
      [DOC("sk-0004")]: workFile("sk-0004", "Fourth", "superseded"),
    });
    const { json } = await run(fixture, "start", "--limit", "100");
    expect(ids(json)).toEqual(["sk-0003", "sk-0001"]);
    expect(json).toMatchObject({ remaining: 0, waiting: ["sk-0002", "sk-0004"] });
  });

  it("works in the linked worktree it runs in, which must hold the listed files", async () => {
    const fixture = closedFixture();
    const linked = candidateWorktree(fixture, fixture.kit);
    const at = { ...fixture, kit: linked };
    commit(fixture.kit, "Add after the worktree", {
      [DOC("sk-0005")]: workFile("sk-0005", "Fifth", "done"),
    });
    expect(await run(at, "start", "--limit", "100")).toMatchObject({
      code: EXIT_REFUSED,
      err: expect.stringContaining(`${DOC("sk-0005")} is on main but not in `),
    });
    expect(existsSync(join(linked, "docs/summaries"))).toBe(false);
    expect((await run(at, "start", "--limit", "1")).json).toMatchObject({
      directory: realpathSync(linked),
    });
    summarized(at, "sk-0003");
    expect((await run(at, "close")).json).toMatchObject({ deleted: ["sk-0003"], problems: [] });
    expect(existsSync(join(linked, DOC("sk-0003")))).toBe(false);
    expect(existsSync(join(fixture.kit, DOC("sk-0003")))).toBe(true);
  });

  it("takes neither an open item nor an unknown status as closed", async () => {
    const fixture = closedFixture({ [DOC("sk-0002")]: workFile("sk-0002", "Second", "finished") });
    expect(ids((await start(fixture, "--limit", "100")).json)).toEqual(["sk-0003", "sk-0001"]);
    summarized(fixture, "sk-0002, sk-0004");
    // The default branch still has the file that the worktree lacks.
    rmSync(join(fixture.kit, DOC("sk-0004")));
    expect((await run(fixture, "close", "--uncited", "sk-0002, sk-0004")).json).toMatchObject({
      deleted: [],
      problems: [
        { code: "summarized-open", path: DOC("sk-0002") },
        { code: "summarized-open", path: DOC("sk-0004") },
      ],
    });
  });

  it("names the invalid entry of covers, a missing index and the deleted files", async () => {
    const fixture = closedFixture();
    const problems = async () => (await run(fixture, "close")).json!.problems;
    const invalid = (message: unknown) =>
      expect.objectContaining({ code: "summary-index-invalid", message });
    summarized(fixture, "sk-0001, sk-3 to sk-0004");
    expect(await problems()).toEqual([
      invalid(expect.stringContaining('"sk-3 to sk-0004" is invalid')),
    ]);
    rmSync(join(fixture.kit, "docs/summaries/README.md"));
    expect(await problems()).toContainEqual(invalid("does not exist"));
    summarized(fixture, "sk-0003", {
      "docs/summaries/rules.md": summary("- In /home/someone/x (sk-0003).\n"),
    });
    expect(await problems()).toMatchObject([{ code: "home-path", line: 8 }]);
    summarized(fixture, "sk-0001 to sk-0003");
    expect((await text(fixture, "close")).out).toContain(
      "Deleted 3 work files of sample-kit: sk-0001 to sk-0003\n",
    );
  });

  it("never reads a damaged or shortened covers as work that is free again", async () => {
    const fixture = closedFixture();
    summarized(fixture, "sk-0001, sk-0003");
    await run(fixture, "close");
    commit(fixture.kit, "Summarize", {});
    const covers = (value: string) =>
      writeFileSync(join(fixture.kit, "docs/summaries/README.md"), index(value));
    covers("sk-0002");
    expect(await run(fixture, "close")).toMatchObject({
      code: EXIT_INVALID,
      json: {
        deleted: [],
        problems: [
          { code: "summarized-dropped", message: expect.stringContaining("sk-0001, sk-0003,") },
        ],
      },
    });
    covers("sk-0001 - sk-0003");
    expect(await run(fixture, "start", "--limit", "1")).toMatchObject({
      code: EXIT_REFUSED,
      err: expect.stringContaining("summary-index-invalid"),
    });
    commit(fixture.kit, "Damage the index", {});
    const io = liveIo(fixture, fixture.kit);
    const create = ["work", "new", "sk-0003", "--title", "Again", "--scope", "Reuse."];
    expect(await main(io, create)).toBe(EXIT_REFUSED);
    expect(io.output().err).toContain("summary-index-invalid");
    // A correct index in the worktree repairs a damaged one on the default branch.
    covers("sk-0001 to sk-0003");
    expect((await run(fixture, "close")).json).toMatchObject({ deleted: ["sk-0002"] });
  });

  it("warns in start, check and close when a limit is close, and refuses nothing for it", async () => {
    const fixture = closedFixture();
    const config = JSON.parse(
      readFileSync(join(fixture.root, "coordination-kit.json"), "utf8"),
    ) as { projects: Record<string, object> };
    config.projects[KIT] = { ...config.projects[KIT], summaries: { maxFileKB: 1, maxTotalKB: 1 } };
    commit(fixture.root, "Lower the limits", { "coordination-kit.json": JSON.stringify(config) });
    const long = (size: number) =>
      summary(`- ${"x".repeat(size - summary("-  (sk-0003)\n").length)} (sk-0003)\n`);
    const near = ["summary-near-limit", "summaries-near-limit"];
    const codes = (json: Record<string, unknown> | null) =>
      (json!.warnings as { code: string }[]).map(({ code }) => code);

    summarized(fixture, "sk-0003", { "docs/summaries/rules.md": long(819) });
    expect(codes((await run(fixture, "close")).json)).toEqual([]);
    summarized(fixture, "sk-0003", { "docs/summaries/rules.md": long(820) });
    const begun = await run(fixture, "start", "--limit", "1");
    expect(codes(begun.json)).toEqual(near);
    expect((await text(fixture, "start", "--limit", "1")).out).toMatch(
      / 0\.8 of 1 KB: ask the user whether to raise summaries\.maxTotalKB [^\n]+\(summaries-near-limit\)\n/u,
    );
    const io = liveIo(fixture, fixture.kit);
    await main(io, ["--format=json", "check", KIT]);
    const checked = JSON.parse(io.output().out) as Record<string, unknown>;
    expect(codes(checked)).toEqual(["remote-missing", ...near]);
    expect(checked.problems).not.toContainEqual(
      expect.objectContaining({ path: "docs/summaries" }),
    );

    expect((await run(fixture, "close")).json!.warnings).toMatchObject(
      near.map((code) => ({ code, subject: KIT })),
    );

    summarized(fixture, "sk-0003", { "docs/summaries/rules.md": long(1025) });
    expect(codes((await run(fixture, "start", "--limit", "1")).json)).toEqual([
      "summary-too-large",
      "summaries-too-large",
    ]);
  });

  it("lets check accept a covered superseded item and a run in progress", async () => {
    const fixture = closedFixture({
      [DOC("sk-0005")]: workFile("sk-0005", "Next", "approved", { supersedes: "sk-0003" }),
    });
    writeLink(realpathSync(fixture.kit), realpathSync(fixture.root));
    const codes = async () => {
      const io = liveIo(fixture, fixture.kit);
      await main(io, ["--format=json", "check", KIT]);
      const { problems } = JSON.parse(io.output().out) as { problems: { code: string }[] };
      return problems.map(({ code }) => code);
    };
    rmSync(join(fixture.kit, DOC("sk-0003")));
    expect(await codes()).toEqual(["supersedes-missing"]);
    summarized(fixture, "sk-0003");
    expect(await codes()).toEqual([]);
    // summary close writes the link while a covered file exists; afterwards it is missing.
    commit(fixture.kit, "Summarize more", {
      "docs/summaries/more.md": summary().replace("title: Rules", "title: More"),
      "docs/summaries/README.md": index("sk-0001, sk-0003"),
    });
    expect(await codes()).toEqual([]);
    rmSync(join(fixture.kit, DOC("sk-0001")));
    expect(await codes()).toEqual(["summary-unlisted"]);
  });

  it("preflights local work paths before summary start and work new", async () => {
    const fixture = closedFixture();
    const outside = join(fixture.base, "outside.md");
    writeFileSync(outside, "Keep me.\n");
    const path = join(fixture.kit, DOC("sk-0003"));
    rmSync(path);
    symlinkSync(outside, path);

    const started = await start(fixture, "--limit", "1");
    expect(started.code).toBe(EXIT_INVALID);
    expect(started.err).toContain("symbolic link");
    expect(existsSync(join(fixture.kit, "docs/summaries/README.md"))).toBe(false);

    const io = liveIo(fixture, fixture.kit);
    expect(
      await main(io, ["work", "new", "sk-9999", "--title", "Again", "--scope", "Reuse."]),
    ).toBe(EXIT_INVALID);
    expect(io.output().err).toContain("symbolic link");
    expect(existsSync(join(fixture.kit, DOC("sk-9999")))).toBe(false);
    expect(readFileSync(outside, "utf8")).toBe("Keep me.\n");
  });

  it("preflights local work paths before summary close writes or deletes", async () => {
    const fixture = closedFixture();
    summarized(fixture, "sk-0003");
    const indexPath = join(fixture.kit, "docs/summaries/README.md");
    const before = readFileSync(indexPath, "utf8");
    const outside = join(fixture.base, "outside.md");
    writeFileSync(outside, "Keep me.\n");
    const path = join(fixture.kit, DOC("sk-0003"));
    rmSync(path);
    symlinkSync(outside, path);

    const closed = await run(fixture, "close");
    expect(closed.code).toBe(EXIT_INVALID);
    expect(closed.err).toContain("symbolic link");
    expect(readFileSync(indexPath, "utf8")).toBe(before);
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    expect(readFileSync(outside, "utf8")).toBe("Keep me.\n");
    expect(existsSync(join(fixture.kit, DOC("sk-0001")))).toBe(true);
  });

  it("preflights summary file types before start writes", async () => {
    const fixture = closedFixture();
    const directory = join(fixture.kit, "docs/summaries");
    const archive = join(directory, "archive");
    mkdirSync(archive, { recursive: true });
    const outside = join(fixture.base, "outside.md");
    writeFileSync(outside, summary());
    const target = join(directory, "rules.md");
    symlinkSync(outside, target);

    const linked = await run(fixture, "start", "--limit", "1");
    expect(linked.code).toBe(EXIT_INVALID);
    expect(linked.err).toContain("symbolic link");
    expect(existsSync(join(directory, "README.md"))).toBe(false);
    expect(lstatSync(archive).isDirectory()).toBe(true);
    expect(readFileSync(outside, "utf8")).toBe(summary());

    rmSync(target);
    mkdirSync(target);
    const nonRegular = await run(fixture, "start", "--limit", "1");
    expect(nonRegular.code).toBe(EXIT_INVALID);
    expect(nonRegular.err).toContain("not a regular file");
    expect(existsSync(join(directory, "README.md"))).toBe(false);
  });

  it("preflights the summary index before close writes or deletes", async () => {
    const fixture = closedFixture();
    summarized(fixture, "sk-0003");
    const indexPath = join(fixture.kit, "docs/summaries/README.md");
    const outside = join(fixture.base, "outside.md");
    const outsideText = "---\ncovers: sk-0003\n---\n\n# Outside\n";
    writeFileSync(outside, outsideText);
    rmSync(indexPath);
    symlinkSync(outside, indexPath);

    const closed = await run(fixture, "close");
    expect(closed.code).toBe(EXIT_INVALID);
    expect(closed.err).toContain("symbolic link");
    expect(readFileSync(outside, "utf8")).toBe(outsideText);
    expect(lstatSync(indexPath).isSymbolicLink()).toBe(true);
    expect(existsSync(join(fixture.kit, DOC("sk-0003")))).toBe(true);
  });

  it("preflights relink targets before close writes or deletes", async () => {
    const fixture = closedFixture({
      "docs/guide.md": "See [rule](work/sk-0003.md).\n",
    });
    summarized(fixture, "sk-0003");
    const indexPath = join(fixture.kit, "docs/summaries/README.md");
    const before = "---\ncovers: sk-0003\n---\n\n# Stale\n";
    writeFileSync(indexPath, before);
    const guide = join(fixture.kit, "docs/guide.md");
    const outside = join(fixture.base, "outside.md");
    const outsideText = "See [rule](work/sk-0003.md).\n";
    writeFileSync(outside, outsideText);
    rmSync(guide);
    symlinkSync(outside, guide);

    const closed = await run(fixture, "close");
    expect(closed.code).toBe(EXIT_INVALID);
    expect(closed.err).toContain("symbolic link");
    expect(readFileSync(indexPath, "utf8")).toBe(before);
    expect(readFileSync(outside, "utf8")).toBe(outsideText);
    expect(lstatSync(guide).isSymbolicLink()).toBe(true);
    expect(existsSync(join(fixture.kit, DOC("sk-0003")))).toBe(true);
  });

  it("allows real summary directories in start and close", async () => {
    const fixture = closedFixture();
    const archive = join(fixture.kit, "docs/summaries/archive");
    mkdirSync(archive, { recursive: true });
    const notes = join(archive, "notes.md");
    writeFileSync(notes, "Notes\n");

    expect((await run(fixture, "start", "--limit", "1")).code).toBe(EXIT_OK);
    writeFileSync(join(fixture.kit, "docs/summaries/rules.md"), summary("- A rule (sk-0003).\n"));
    expect(await run(fixture, "close")).toMatchObject({
      code: EXIT_OK,
      json: { deleted: ["sk-0003"], problems: [] },
    });
    expect(lstatSync(archive).isDirectory()).toBe(true);
    expect(readFileSync(notes, "utf8")).toBe("Notes\n");
  });
});
