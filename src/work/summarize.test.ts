import {
  appendFileSync,
  existsSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../cli.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { TEST_CONTEXT } from "../core/testFixtures.ts";
import { Store } from "../store/db.ts";
import { finishWork, readWorkRecords } from "../store/work-records/work.ts";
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

const summary = (body = "- A rule (sk-0003).\n") =>
  `---\ntitle: Rules\nread-when: You change a rule\nupdated: 2026-11-02\n---\n\n## Decisions\n\n${body}`;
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

describe("summary start and close", () => {
  it("selects closed work files in closing order by count, share or date", async () => {
    const fixture = closedFixture();
    const one = await run(fixture, "start", "--limit", "1");
    expect(one).toMatchObject({
      code: EXIT_OK,
      json: { app: KIT, covers: "sk-0003", limits: { maxFileKB: 6, maxTotalKB: 40 }, remaining: 2 },
    });
    expect(ids(one.json)).toEqual(["sk-0003"]);
    expect(ids((await run(fixture, "start", "--limit", "50%")).json)).toEqual([
      "sk-0003",
      "sk-0001",
    ]);
    const all = (await run(fixture, "start", "--limit", "100")).json;
    expect(ids(all)).toEqual(["sk-0003", "sk-0001", "sk-0002"]);
    const closings = (all!.docs as { closedAt: string | null }[]).map(({ closedAt }) => closedAt);
    expect(closings).not.toContain(null);
    // An item that closed at the cutoff itself stays.
    expect((await text(fixture, "start", "--before", closings[0]!)).out).toBe(
      "No closed work files of sample-kit to summarize\nClosed work files that stay: 3\n",
    );
    expect(ids((await run(fixture, "start", "--before", "2100-01-01")).json)).toHaveLength(3);
    for (const args of [
      [],
      ["--limit", "0"],
      ["--limit", "101%"],
      ["--limit", "half"],
      ["--limit", "1", "--before", "2100-01-01"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await run(fixture, "start", ...args)).code, args.join(" ")).toBe(EXIT_USAGE);
    }
    const { out } = await text(fixture, "start", "--limit", "2", KIT);
    expect(out).toContain("2 closed work files of sample-kit to summarize");
    expect(out).toContain("\ncovers: sk-0001, sk-0003\n");
    expect(out).toContain("Next: summary close sample-kit");
    expect(await text(fixture, "close")).toEqual({ code: EXIT_OK, out: nothingToClose(fixture) });
    // An item that reopened counts from its last close.
    for (const status of ["approved", "done"]) {
      commit(fixture.kit, "Reopen, then close", {
        [DOC("sk-0003")]: workFile("sk-0003", "Third", status),
      });
    }
    expect(ids((await run(fixture, "start", "--limit", "100")).json)).toEqual([
      "sk-0001",
      "sk-0002",
      "sk-0003",
    ]);
  });

  it("deletes the covered files and their store records", async () => {
    const fixture = closedFixture();
    const layout = loadLayout(fixture.root);
    const kit = live(fixture, IDS.kit, fixture.kit);
    const actor = { conversation: IDS.kit, crew: KIT };
    // The store tracks sk-0004 and closed sk-0003.
    await workTake(kit, itemOf(kit, KIT, "sk-0004"));
    const store = Store.forLayout(TEST_CONTEXT, layout);
    finishWork(store, actor, { owner: KIT, ref: { id: "sk-0003", repository: KIT } });
    store.close();

    summarized(fixture, "sk-0001, sk-0003");
    expect(await run(fixture, "start", "--limit", "1")).toMatchObject({
      code: EXIT_REFUSED,
      err: expect.stringMatching(/summaries-unfinished.*take those IDs out of covers/u),
    });
    const closed = await run(fixture, "close", KIT);
    expect(closed).toMatchObject({
      code: EXIT_OK,
      json: { deleted: ["sk-0001", "sk-0003"], problems: [] },
    });
    const events = closed.json!.events as { after: number; before: number };
    expect(events.before - events.after).toBe(1);
    expect(existsSync(join(fixture.kit, DOC("sk-0003")))).toBe(false);
    expect(existsSync(join(fixture.kit, DOC("sk-0002")))).toBe(true);
    const after = Store.forLayout(TEST_CONTEXT, layout);
    expect([...readWorkRecords(after).values()].map(({ id }) => id)).toEqual(["sk-0004"]);
    after.close();
    // The deletions are not committed yet.
    expect(await text(fixture, "close")).toEqual({ code: EXIT_OK, out: nothingToClose(fixture) });
    commit(fixture.kit, "Delete the summarized files", {});
    const show = liveIo(fixture, fixture.kit);
    expect(await main(show, ["--format=json", "work", "show", "sk-0003"])).toBe(EXIT_REFUSED);
    expect(show.output().err).toMatch(/work-file-missing.*docs\/summaries .* covers this work/u);

    // A store record left behind changes nothing in what work file reports.
    const left = Store.forLayout(TEST_CONTEXT, layout);
    finishWork(left, actor, { owner: KIT, ref: { id: "sk-0003", repository: KIT } });
    left.close();
    const file = liveIo(fixture, fixture.kit);
    expect(await main(file, ["work", "file", "sk-0003"])).toBe(EXIT_REFUSED);
    expect(file.output().err).toMatch(/docs\/summaries .* covers this work.*work-file-missing/u);

    // The next run keeps what is covered, and no new item reuses a covered ID.
    expect((await run(fixture, "start", "--limit", "100")).json).toMatchObject({
      covers: "sk-0001 to sk-0003",
      summaryBytes: Buffer.byteLength(summary()),
    });
    const io = liveIo(fixture, fixture.kit);
    const create = ["work", "new", "sk-0003", "--title", "Again", "--scope", "Reuse."];
    expect(await main(io, create)).toBe(EXIT_REFUSED);
    expect(io.output().err).toContain("work-exists");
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
      apps: Record<string, object>;
    };
    config.apps[KIT] = { ...config.apps[KIT], summaries: { maxFileKB: 1, maxTotalKB: 1 } };
    commit(fixture.root, "Lower the limits", { "coordination-kit.json": JSON.stringify(config) });
    summarized(fixture, "sk-0001, sk-0003 to sk-0004", {
      "docs/summaries/extra.md": "No front matter.\n",
      "docs/summaries/rules.md": summary(`- ${"Long. ".repeat(200)}\n`),
    });
    git(fixture.kit, "rm", "-q", "--cached", DOC("sk-0001"));
    git(fixture.kit, "commit", "-qm", "Untrack");
    appendFileSync(join(fixture.kit, DOC("sk-0003")), "\nNot committed.\n");
    const result = await run(fixture, "close");
    expect(result.code).toBe(EXIT_INVALID);
    expect(result.json).toMatchObject({ deleted: [], events: null });
    const problems = result.json!.problems as { code: string; path: string; line?: number }[];
    expect(problems.map(({ code, path }) => `${code} ${path}`).sort()).toEqual([
      "summaries-too-large docs/summaries",
      "summarized-linked docs/guide.md",
      "summarized-linked docs/guide.md",
      `summarized-open ${DOC("sk-0004")}`,
      `summarized-uncommitted ${DOC("sk-0001")}`,
      `summarized-uncommitted ${DOC("sk-0003")}`,
      "summary-invalid docs/summaries/extra.md",
      "summary-too-large docs/summaries/rules.md",
      "summary-unlisted docs/summaries/extra.md",
    ]);
    expect(existsSync(join(fixture.kit, DOC("sk-0003")))).toBe(true);
    expect((await text(fixture, "close")).out).toContain("nothing was deleted");
  });

  it("leaves out a closed work file whose item the store still tracks", async () => {
    const fixture = closedFixture();
    const kit = live(fixture, IDS.kit, fixture.kit);
    await workTake(kit, itemOf(kit, KIT, "sk-0004"));
    commit(fixture.kit, "Close", { [DOC("sk-0004")]: workFile("sk-0004", "Fourth", "done") });
    const { json } = await run(fixture, "start", "--limit", "100");
    expect(ids(json)).toEqual(["sk-0003", "sk-0001", "sk-0002"]);
    expect(json).toMatchObject({ remaining: 0, waiting: ["sk-0004"] });
  });

  it("works in the linked worktree it runs in and leaves the primary checkout alone", async () => {
    const fixture = closedFixture();
    const linked = candidateWorktree(fixture, fixture.kit);
    const at = { ...fixture, kit: linked };
    expect((await run(at, "start", "--limit", "1")).json).toMatchObject({
      directory: realpathSync(linked),
    });
    summarized(at, "sk-0003");
    expect((await run(at, "close")).json).toMatchObject({ deleted: ["sk-0003"], problems: [] });
    expect(existsSync(join(linked, DOC("sk-0003")))).toBe(false);
    expect(existsSync(join(fixture.kit, DOC("sk-0003")))).toBe(true);
  });

  it("refuses a covered item that is open, also when the worktree lacks its file", async () => {
    const fixture = closedFixture();
    const path = DOC("sk-0004");
    const open = { code: "summarized-open", path, subject: KIT };
    const kit = live(fixture, IDS.kit, fixture.kit);
    summarized(fixture, "sk-0004");
    rmSync(join(fixture.kit, path));
    expect((await run(fixture, "close")).json).toMatchObject({ problems: [open] });
    // Closed and gone from the default branch, but the store still tracks it.
    await workTake(kit, itemOf(kit, KIT, "sk-0004"));
    commit(fixture.kit, "Close", { [path]: workFile("sk-0004", "Fourth", "done") });
    commit(fixture.kit, "Delete", { [path]: null });
    expect(await run(fixture, "close")).toMatchObject({
      code: EXIT_INVALID,
      json: { deleted: [], events: null, problems: [open] },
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
    expect(await problems()).toMatchObject([{ code: "home-path", line: 9 }]);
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
    ) as { apps: Record<string, object> };
    config.apps[KIT] = { ...config.apps[KIT], summaries: { maxFileKB: 1, maxTotalKB: 1 } };
    commit(fixture.root, "Lower the limits", { "coordination-kit.json": JSON.stringify(config) });
    const long = (size: number) => summary(`- ${"x".repeat(size - summary("- \n").length)}\n`);
    const near = ["summary-near-limit", "summaries-near-limit"];
    const codes = (json: Record<string, unknown> | null) =>
      (json!.warnings as { code: string }[]).map(({ code }) => code);

    summarized(fixture, "sk-0003", { "docs/summaries/rules.md": long(819) });
    expect(codes((await run(fixture, "close")).json)).toEqual([]);
    summarized(fixture, "sk-0003", { "docs/summaries/rules.md": long(820) });
    const start = await run(fixture, "start", "--limit", "1");
    expect(codes(start.json)).toEqual(near);
    expect((await text(fixture, "start", "--limit", "1")).out).toMatch(
      /\nwarning: [^\n]+ 0\.8 of 1 KB: raise summaries\.maxTotalKB [^\n]+\(summaries-near-limit\)\n/u,
    );
    const io = liveIo(fixture, fixture.kit);
    await main(io, ["--format=json", "check", KIT]);
    const checked = JSON.parse(io.output().out) as Record<string, unknown>;
    expect(codes(checked)).toEqual(near);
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

  it("lets check accept a superseded item that a summary covers", async () => {
    const fixture = closedFixture({
      [DOC("sk-0005")]: workFile("sk-0005", "Next", "approved", { supersedes: "sk-0003" }),
    });
    const codes = async () => {
      const io = liveIo(fixture, fixture.kit);
      await main(io, ["--format=json", "check", KIT]);
      const { problems } = JSON.parse(io.output().out) as { problems: { code: string }[] };
      return problems.map(({ code }) => code).filter((code) => code !== "remote-missing");
    };
    rmSync(join(fixture.kit, DOC("sk-0003")));
    expect(await codes()).toEqual(["supersedes-missing"]);
    summarized(fixture, "sk-0003");
    expect(await codes()).toEqual([]);
  });
});
