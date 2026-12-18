import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { startWork } from "../store/work-records/work.ts";
import { localItems, validate } from "../work/journal.ts";
import { commit, GAME, git, IDS, KIT, liveFixture, liveIo, workFile } from "../work/testLive.ts";

const OPERATOR_ACTOR = { nativeId: null, role: OPERATOR };

/** Two clones of a single-app project sharing one bare origin; `workSync` enables work sync. */
async function fixture(workSync = true) {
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
  if (workSync) {
    const path = join(a.cwd, "coordination-kit.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    config.apps.sample.workSync = true;
    writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
  }
  a.git("add", "coordination-kit.json", ".gitignore");
  a.git("commit", "-m", "Set up");
  a.git("push", "origin", "main");
  const b = clone("second");
  await b.ok("init");
  return { a, b, cleanup: () => rmSync(scratch, { force: true, recursive: true }), scratch };
}
it("refuses an app that does not enable work sync before any Git work", async () => {
  const { a, cleanup, scratch } = await fixture(false);
  try {
    a.propose("sample-0001");
    const refused = await a.invoke("work", "sync");
    expect(refused).toMatchObject({ code: 3, out: "" });
    expect(refused.err).toContain("work-sync-disabled");
    expect(refused.err).toContain("set apps.sample.workSync to true in coordination-kit.json");
    expect(a.git("--git-dir", join(scratch, "bare"), "for-each-ref")).not.toContain(
      "coordination-kit-work",
    );
    expect(a.git("for-each-ref", "refs/coordination-kit/")).toBe("");
    const state = join(a.cwd, ".coordination-kit");
    expect(
      existsSync(state) ? readdirSync(state).filter((f) => f.startsWith("work-sync")) : [],
    ).toEqual([]);
  } finally {
    cleanup();
  }
});
it("keeps offline work, syncs two clones and adopts the published side of a conflict", async () => {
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
    // The published claim wins; the dependent waits one sync.
    const result = await b.invoke("work", "sync");
    expect(result).toMatchObject({ code: 1, err: "" });
    expect(JSON.parse(result.out)).toMatchObject({
      adopted: ["sample-0002"],
      conflicts: ["sample-0004"],
      invalid: [],
      newJournal: null,
    });
    await a.ok("work", "sync");
    expect((await a.ok("work", "show", "sample-0003")).proposal.title).toBe("sample-0003");
    expect((await a.ok("work", "show", "sample-0002")).proposal.title).toBe("Left");
    expect(b.git("rev-parse", "refs/coordination-kit/work-base")).toBe(JSON.parse(result.out).tip);
    b.git("update-ref", "-d", "refs/remotes/origin/coordination-kit-work");
    b.git("gc", "--prune=now");
    const synced = await b.ok("work", "sync");
    expect(synced).toMatchObject({ adopted: [], conflicts: [] });
    const published = JSON.parse(b.git("show", `${synced.tip}:sample-0002.json`));
    expect(published.entries[0].data.title).toBe("Left");
    expect(b.git("show", `${synced.tip}:sample-0004.json`)).toContain("Child");
    // The local record keeps its own proposal.
    expect((await b.ok("work", "show", "sample-0002")).proposal.title).toBe("Right");
    expect(b.git("status", "--porcelain")).toBe("");
    expect((await a.ok("work", "sync")).tip).toBe(synced.tip);
    // A rewritten branch that no longer contains the last tip a clone saw is refused.
    const bare = join(a.cwd, "..", "bare");
    const rewritten = a.git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "--git-dir",
      bare,
      "commit-tree",
      "coordination-kit-work^{tree}",
      "-m",
      "Rewritten",
    );
    a.git("--git-dir", bare, "update-ref", "refs/heads/coordination-kit-work", rewritten);
    const diverged = await a.invoke("work", "sync");
    expect(diverged.code).toBe(3);
    expect(diverged.err).toContain("work-journal-diverged");
    a.git("--git-dir", bare, "update-ref", "-d", "refs/heads/coordination-kit-work");
    // A deleted branch starts a fresh journal from the local items.
    const fresh = await a.ok("work", "sync");
    expect(fresh.newJournal).toEqual({ previousTip: synced.tip });
    expect(a.git("--git-dir", bare, "rev-parse", "coordination-kit-work")).toBe(fresh.tip);
    expect(a.git("--git-dir", bare, "rev-list", "--count", "coordination-kit-work")).toBe("1");
    expect(a.git("--git-dir", bare, "log", "-1", "--format=%B", "coordination-kit-work")).toBe(
      `Restart work journal\n\nCoordination-Kit-Previous-Tip: ${synced.tip}`,
    );
    expect((await a.ok("work", "sync")).newJournal).toBeNull();
    // Another clone at the recorded previous tip follows the restart and publishes its items.
    b.propose("sample-0005");
    const followed = await b.ok("work", "sync");
    expect(followed).toMatchObject({ adopted: [], conflicts: [], newJournal: fresh.newJournal });
    expect(b.git("rev-list", "--count", followed.tip)).toBe("2");
    expect((await b.ok("work", "sync")).newJournal).toBeNull();
    expect((await a.ok("work", "sync")).tip).toBe(followed.tip);
    expect((await a.ok("work", "show", "sample-0005")).proposal.state).toBe("proposed");
    // A restart that records another previous tip is refused.
    const restarted = a.git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "--git-dir",
      bare,
      "commit-tree",
      "coordination-kit-work^{tree}",
      "-m",
      `Restart work journal\n\nCoordination-Kit-Previous-Tip: ${tip}`,
    );
    a.git("--git-dir", bare, "update-ref", "refs/heads/coordination-kit-work", restarted);
    const refused = await b.invoke("work", "sync");
    expect(refused.code).toBe(3);
    expect(refused.err).toContain("work-journal-diverged");
  } finally {
    cleanup();
  }
});
it("shares work and its released commit without dispatch or private references", async () => {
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
    await run(a, "ready", id, "--summary", "Checked", "--evidence", "private-evidence");
    const { tip } = await run(a, "sync");
    expect(git(a.kit, "show", `${tip}:${id}.json`)).not.toMatch(/private-|nativeId|dispatch/);
    commit(b.kit, "Older checkout", { [`docs/work/${id}.md`]: null });
    const stale = liveIo(b, b.kit, IDS.kit);
    expect(await main(stale, ["work", "sync"])).toBe(1);
    expect(stale.output().err).toBe("");
    expect(JSON.parse(stale.output().out).conflicts).toEqual([id]);
    commit(b.kit, "Catch up", { [`docs/work/${id}.md`]: files.kit[id]! });
    await run(b, "sync");
    expect((await run(b, "show", id)).record.state).toBe("ready");
    expect((await run(b, "sync")).tip).toBe(tip);
    const released = commit(a.kit, "Finish", {
      [`docs/work/${id}.md`]: workFile(id, "Kit item", "done", { owner: KIT }),
    });
    git(a.kit, "push", "-q", "origin", "main");
    await run(a, "verify", id);
    const closed = await run(a, "sync");
    expect((await run(b, "sync")).tip).toBe(closed.tip);
    expect((await run(b, "show", id)).record).toMatchObject({
      commit: released,
      finishedStatus: "done",
    });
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
    startWork(store, actor, { owner: KIT, parent: null, ref: current });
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
    expect(items.get(current.id)?.entries.map(({ kind }) => kind)).toEqual([
      "work.started",
      "work.finished",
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
          alpha: { path: "apps/alpha", workSync: true },
          beta: { path: "apps/beta", workSync: true },
          "game-coordinator": { path: "." },
          [GAME]: {
            defaultRole: "tech",
            name: "Sample",
            path: `../${GAME}`,
            roles: ["art", "tech"],
            workSync: true,
          },
          [KIT]: { path: `../${KIT}`, workSync: true },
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

  it("adopts a cancel published after both clones started the item", async () => {
    const id = "sk-0001";
    const { a, b, cleanup, work } = pair("kit", {
      [id]: workFile(id, "Kit item", "approved", { owner: KIT }),
    });
    const cancelled = workFile(id, "Kit item", "cancelled", { owner: KIT });
    try {
      expect((await work(b, "start", id)).code).toBe(0);
      expect((await work(a, "start", id)).code).toBe(0);
      commit(a.kit, "Cancel", { [`docs/work/${id}.md`]: cancelled });
      expect((await work(a, "cancel", id)).code).toBe(0);
      expect((await work(a, "sync")).code).toBe(0);
      commit(b.kit, "Cancel", { [`docs/work/${id}.md`]: cancelled });
      expect(await work(b, "sync")).toMatchObject({
        code: 1,
        json: { adopted: [id], conflicts: [], invalid: [] },
      });
      expect((await work(b, "show", id)).json.record).toMatchObject({
        finishedStatus: "cancelled",
        state: "finished",
      });
      expect(await work(b, "sync")).toMatchObject({
        code: 0,
        json: { adopted: [], conflicts: [] },
      });
      expect(await work(a, "sync")).toMatchObject({
        code: 0,
        json: { adopted: [], conflicts: [] },
      });
    } finally {
      cleanup();
    }
  });

  it("reports an item whose work file breaks the field rules and syncs the rest", async () => {
    const [first, second] = ["sk-0001", "sk-0002"];
    const { a, b, cleanup, work } = pair("kit", {
      [first]: workFile(first, "First", "approved", { owner: KIT }),
      [second]: workFile(second, "Second", "approved", { owner: KIT }),
    });
    try {
      expect((await work(a, "start", first)).code).toBe(0);
      expect((await work(a, "start", second)).code).toBe(0);
      expect((await work(a, "sync")).code).toBe(0);
      commit(b.kit, "Break the owner", {
        [`docs/work/${first}.md`]: workFile(first, "First", "approved", {
          owner: "Not An Address",
        }),
      });
      const { code, json } = await work(b, "sync");
      expect(code).toBe(1);
      expect(json).toMatchObject({
        conflicts: [first],
        invalid: [{ code: "field-invalid", id: first }],
      });
      expect(json.invalid[0].message).toContain("owner");
      expect((await work(b, "show", second)).json.record.state).toBe("started");
    } finally {
      cleanup();
    }
  });
});
