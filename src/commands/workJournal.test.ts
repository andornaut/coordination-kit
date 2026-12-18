import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../cli.ts";
import { OPERATOR } from "../core/address.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { TEST_CONTEXT } from "../core/testFixtures.ts";
import { MEMORY, Store } from "../store/db.ts";
import { propose, recordProposal } from "../store/projects/testProposals.ts";
import { RENAME_KIND, renameEventKey } from "../store/renames.ts";
import { recordEvidence, startWork } from "../store/work-records/work.ts";
import { localItems, validate } from "../work/journal.ts";
import { commit, GAME, git, IDS, KIT, liveFixture, liveIo, workFile } from "../work/testLive.ts";

const OPERATOR_ACTOR = { nativeId: null, role: OPERATOR };

async function fixture() {
  const scratch = mkdtempSync(join(tmpdir(), "ck-journal-"));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const bare = join(scratch, "bare");
  git(scratch, "init", "--bare", "-b", "main", bare);
  const clone = (name: string) => {
    const cwd = join(scratch, name);
    git(scratch, "clone", bare, cwd);
    git(cwd, "config", "user.name", "Test");
    git(cwd, "config", "user.email", "test@example.test");
    async function invoke(...args: string[]) {
      let err = "",
        out = "";
      const code = await main(
        {
          cwd,
          // The operator: a plain shell with no session binding.
          env: { ...process.env, CLAUDE_CODE_SESSION_ID: undefined, CODEX_THREAD_ID: undefined },
          err: (s) => {
            err += s;
          },
          out: (s) => {
            out += s;
          },
        },
        args,
      );
      return { code, err, out };
    }
    async function ok(...args: string[]) {
      const result = await invoke(...args);
      expect(result.err).toBe("");
      expect(result.code).toBe(0);
      return JSON.parse(result.out);
    }
    /** Record proposal events in this clone's store, as Coordination Kit 20 did. */
    const record = (write: (store: Store) => void) => {
      const store = Store.forLayout(TEST_CONTEXT, loadLayout(cwd));
      try {
        write(store);
      } finally {
        store.close();
      }
    };
    const proposeItem = (id: string, title = id, dependsOn: readonly string[] = []) =>
      record((store) => propose(store, OPERATOR_ACTOR, { dependsOn, id, owner: "sample", title }));
    return {
      cwd,
      git: (...args: string[]) => git(cwd, ...args),
      invoke,
      ok,
      propose: proposeItem,
      record,
    };
  };
  const a = clone("first");
  writeFileSync(join(a.cwd, ".gitignore"), "/.*-kit/\n.worktrees/\n");
  await a.ok("init", "--app", "sample");
  a.git("add", "coordination-kit.json", ".gitignore");
  a.git("commit", "-m", "Set up");
  a.git("push", "origin", "main");
  const b = clone("second");
  await b.ok("init");
  return { a, b, cleanup: () => rmSync(scratch, { force: true, recursive: true }), scratch };
}
it("keeps offline work, syncs two clones and rejects conflicting claims", async () => {
  const { a, b, cleanup } = await fixture();
  try {
    const url = a.git("remote", "get-url", "origin");
    a.git("remote", "set-url", "origin", `${url}-unavailable`);
    a.propose("sample-0001");
    expect((await a.invoke("work", "sync")).code).toBe(1);
    a.git("remote", "set-url", "origin", url);
    await a.ok("work", "sync");
    await b.ok("work", "sync");
    expect((await b.ok("work", "show", "sample-0001")).proposal.state).toBe("proposed");
    const item = { id: "sample-0001", owner: "sample" };
    a.record((store) => {
      recordProposal(store, OPERATOR_ACTOR, "started", item);
      recordProposal(store, OPERATOR_ACTOR, "closed", item, {
        reason: "No longer needed",
        state: "cancelled",
      });
    });
    const { tip } = await a.ok("work", "sync");
    expect(a.git("show", `${tip}:sample-0001.json`)).not.toContain("nativeId");
    expect((await b.ok("work", "sync")).tip).toBe(tip);
    expect((await b.ok("work", "show", "sample-0001")).proposal.state).toBe("cancelled");
    expect((await b.ok("work", "sync")).tip).toBe(tip);
    a.propose("sample-0002", "Left");
    b.propose("sample-0002", "Right");
    await a.ok("work", "sync");
    b.propose("sample-0003");
    b.propose("sample-0004", "Child", ["sample-0002"]);
    const result = await b.invoke("work", "sync");
    expect(result).toMatchObject({ code: 1, err: "" });
    expect(JSON.parse(result.out).conflicts).toEqual(["sample-0002", "sample-0004"]);
    await a.ok("work", "sync");
    expect((await a.ok("work", "show", "sample-0003")).proposal.title).toBe("sample-0003");
    expect((await a.ok("work", "show", "sample-0002")).proposal.title).toBe("Left");
    expect(b.git("rev-parse", "refs/coordination-kit/work-base")).toBe(JSON.parse(result.out).tip);
    b.git("update-ref", "-d", "refs/remotes/origin/coordination-kit-work");
    b.git("gc", "--prune=now");
    expect(JSON.parse((await b.invoke("work", "sync")).out).conflicts).toEqual([
      "sample-0002",
      "sample-0004",
    ]);
    expect((await b.ok("work", "show", "sample-0002")).proposal.title).toBe("Right");
    expect(b.git("status", "--porcelain")).toBe("");
    a.git(
      "--git-dir",
      join(a.cwd, "..", "bare"),
      "update-ref",
      "-d",
      "refs/heads/coordination-kit-work",
    );
    expect((await a.invoke("work", "sync")).err).toContain("work-journal-branch-missing");
  } finally {
    cleanup();
  }
});
it("shares work evidence without dispatch, private references or unrelated coordinator events", async () => {
  const id = "sk-0001";
  const files = { kit: { [id]: workFile(id, "Kit item", "approved", { owner: KIT }) } };
  const a = liveFixture(files);
  const b = liveFixture(files);
  try {
    const bare = join(a.base, "origin");
    git(a.base, "init", "--bare", "-b", "main", bare);
    for (const f of [a, b]) {
      git(f.kit, "remote", "add", "origin", bare);
      git(f.kit, "config", "user.name", "Test");
      git(f.kit, "config", "user.email", "test@example.test");
    }
    async function run(f: typeof a, ...args: string[]) {
      const io = liveIo(f, f.kit, IDS.kit);
      const code = await main(io, ["work", ...args]);
      expect(io.output().err).toBe("");
      expect(code).toBe(0);
      return JSON.parse(io.output().out);
    }
    await run(a, "start", id, "--dispatch", "private-checkout");
    await run(a, "commit", id, "aaaaaaa", "--ref", "private-evidence");
    const { tip } = await run(a, "sync");
    expect(git(a.kit, "show", `${tip}:${id}.json`)).not.toMatch(/private-|nativeId|dispatch/);
    commit(b.kit, "Older checkout", { [`docs/work/${id}.md`]: null });
    const stale = liveIo(b, b.kit, IDS.kit);
    expect(await main(stale, ["work", "sync"])).toBe(1);
    expect(stale.output().err).toBe("");
    expect(JSON.parse(stale.output().out).conflicts).toEqual([id]);
    commit(b.kit, "Catch up", { [`docs/work/${id}.md`]: files.kit[id]! });
    await run(b, "sync");
    expect((await run(b, "show", id)).record.evidence).toMatchObject([{ sha: "aaaaaaa" }]);
    expect((await run(b, "sync")).tip).toBe(tip);
    expect((await run(b, "commit", id, "aaaaaaa")).duplicate).toBe(true);
    await run(a, "commit", id, "bbbbbbb", "--stage", "verified");
    await run(b, "commit", id, "ccccccc", "--stage", "deployed");
    await run(a, "sync");
    const union = await run(b, "sync");
    expect((await run(a, "sync")).tip).toBe(union.tip);
    expect((await run(b, "sync")).tip).toBe(union.tip);
    const recordMerge = (sha: string, ref: string) =>
      run(a, "commit", id, sha, "--stage", "merged", "--ref", ref);
    await recordMerge("ddddddd", "ci:first");
    await recordMerge("eeeeeee", "ci:second");
    await recordMerge("ddddddd", "ci:corrected");
    const corrected = await run(a, "sync");
    expect((await run(b, "sync")).tip).toBe(corrected.tip);
    const { record } = await run(b, "show", id);
    expect(
      record.evidence
        .filter(({ stage }: { stage: string }) => stage === "merged")
        .map(({ sha }: { sha: string }) => sha),
    ).toEqual(["ddddddd", "eeeeeee", "ddddddd"]);
  } finally {
    rmSync(a.base, { force: true, recursive: true });
    rmSync(b.base, { force: true, recursive: true });
  }
});

it("exports one lifecycle for work recorded under a former and the current app ID", () => {
  const store = Store.open(() => new Date(), MEMORY);
  try {
    const actor = { nativeId: IDS.kit, role: KIT };
    const prior = { id: "sk-0001", repository: "old-kit" };
    const current = { id: prior.id, repository: KIT };
    startWork(store, actor, { owner: KIT, parent: null, ref: prior });
    recordEvidence(store, actor, { ref: prior, sha: "aaaaaaa", stage: "merged" });
    startWork(store, actor, { owner: KIT, parent: null, ref: current });
    recordEvidence(store, actor, { ref: current, sha: "bbbbbbb", stage: "verified" });
    // Historical paired finish events; nothing writes them any more.
    for (const [ref, paired] of [
      [current, prior],
      [prior, current],
    ] as const) {
      store.append({
        actor,
        key: `work.finished:${ref.repository}:${ref.id}`,
        kind: "work.finished",
        payload: { ...ref, owner: KIT, pairedRepository: paired.repository },
      });
    }
    const renamed = Store.fromEvents(() => new Date(), store.events());
    const step = { from: "old-kit", kind: "app", to: KIT } as const;
    renamed.append({ actor, key: renameEventKey(step), kind: RENAME_KIND, payload: { ...step } });
    const items = localItems(renamed, KIT, { rootApp: null });
    validate(items, KIT, [KIT]);
    expect(items.get(current.id)?.entries.map(({ data, kind }) => [kind, data.sha])).toEqual([
      ["work.started", undefined],
      ["work.evidence", "aaaaaaa"],
      ["work.evidence", "bbbbbbb"],
      ["work.finished", undefined],
    ]);
  } finally {
    store.close();
  }
});

it("keeps a journal branch per app for apps sharing a checkout", async () => {
  const fixture = liveFixture();
  try {
    commit(fixture.root, "Add two apps", {
      "apps/alpha/docs/work/al-0001.md": workFile("al-0001", "Alpha item", "approved"),
      "apps/beta/docs/work/be-0001.md": workFile("be-0001", "Beta item", "approved"),
      "coordination-kit.json": `${JSON.stringify({
        apps: {
          alpha: { path: "apps/alpha" },
          beta: { path: "apps/beta" },
          "game-coordinator": { path: "." },
          [GAME]: {
            defaultRole: "tech",
            name: "Sample",
            path: `../${GAME}`,
            roles: ["art", "tech"],
          },
          [KIT]: { path: `../${KIT}` },
        },
        schema: 2,
      })}\n`,
    });
    const bare = join(fixture.base, "origin");
    git(fixture.base, "init", "--bare", "-b", "main", bare);
    git(fixture.root, "remote", "add", "origin", bare);
    git(fixture.root, "config", "user.name", "Test");
    git(fixture.root, "config", "user.email", "test@example.test");
    async function run(cwd: string, ...args: string[]) {
      const io = liveIo(fixture, cwd);
      const code = await main(io, ["work", ...args]);
      expect(io.output().err).toBe("");
      expect(code).toBe(0);
      return JSON.parse(io.output().out);
    }
    const alpha = join(fixture.root, "apps", "alpha");
    await run(alpha, "start", "al-0001");
    await run(fixture.root, "start", "beta:be-0001");
    const first = await run(alpha, "sync");
    expect(first).toMatchObject({ items: 1, repository: "alpha" });
    const second = await run(fixture.root, "sync", "beta");
    expect(second).toMatchObject({ items: 1, repository: "beta" });
    expect(
      git(bare, "for-each-ref", "--format=%(refname)", "refs/heads/coordination-kit-work*"),
    ).toBe("refs/heads/coordination-kit-work-alpha\nrefs/heads/coordination-kit-work-beta");
    expect(git(bare, "ls-tree", "--name-only", "coordination-kit-work-alpha")).toBe("al-0001.json");
    expect(git(bare, "show", "coordination-kit-work-beta:be-0001.json")).toContain(
      '"role":"coordination-kit/operator"',
    );
    expect((await run(alpha, "sync")).tip).toBe(first.tip);
  } finally {
    rmSync(fixture.base, { force: true, recursive: true });
  }
});

describe("work sync against the work file on main", () => {
  /** Two checkouts of `app` sharing one origin, each starting with `files` on main. */
  function pair(app: "game" | "kit", files: Record<string, string>) {
    const a = liveFixture({ [app]: files });
    const b = liveFixture({ [app]: files });
    const bare = join(a.base, "origin");
    git(a.base, "init", "--bare", "-b", "main", bare);
    for (const f of [a, b]) {
      git(f[app], "remote", "add", "origin", bare);
      git(f[app], "config", "user.name", "Test");
      git(f[app], "config", "user.email", "test@example.test");
    }
    const session = app === "kit" ? IDS.kit : IDS.tech;
    async function work(f: typeof a, ...args: string[]) {
      const io = liveIo(f, f[app], session);
      const code = await main(io, ["work", ...args]);
      expect(io.output().err).toBe("");
      return { code, json: JSON.parse(io.output().out) };
    }
    return {
      a,
      b,
      cleanup() {
        rmSync(a.base, { force: true, recursive: true });
        rmSync(b.base, { force: true, recursive: true });
      },
      work,
    };
  }

  it("refuses an item whose owner differs from the work file's owner on main", async () => {
    const id = "sg-0001";
    const tech = workFile(id, "Game item", "approved");
    const { a, b, cleanup, work } = pair("game", { [id]: tech });
    try {
      expect((await work(a, "start", id)).code).toBe(0);
      expect((await work(a, "sync")).code).toBe(0);
      commit(b.game, "Reassign to art", {
        [`docs/work/${id}.md`]: workFile(id, "Game item", "approved", { design: "art" }),
      });
      expect(await work(b, "sync")).toMatchObject({ code: 1, json: { conflicts: [id] } });
      commit(b.game, "Reassign to tech", { [`docs/work/${id}.md`]: tech });
      expect(await work(b, "sync")).toMatchObject({ code: 0, json: { conflicts: [] } });
    } finally {
      cleanup();
    }
  });

  it("refuses a finished item whose disposition differs from the work file's status", async () => {
    const id = "sk-0001";
    const { a, b, cleanup, work } = pair("kit", {
      [id]: workFile(id, "Kit item", "approved", { owner: KIT }),
    });
    const cancelled = workFile(id, "Kit item", "cancelled", { owner: KIT });
    try {
      expect((await work(a, "start", id)).code).toBe(0);
      commit(a.kit, "Cancel", { [`docs/work/${id}.md`]: cancelled });
      expect((await work(a, "cancel", id)).code).toBe(0);
      expect((await work(a, "sync")).code).toBe(0);
      expect(await work(b, "sync")).toMatchObject({ code: 1, json: { conflicts: [id] } });
      commit(b.kit, "Cancel", { [`docs/work/${id}.md`]: cancelled });
      expect(await work(b, "sync")).toMatchObject({ code: 0, json: { conflicts: [] } });
      expect((await work(b, "show", id)).json.record.finishedStatus).toBe("cancelled");
    } finally {
      cleanup();
    }
  });
});
