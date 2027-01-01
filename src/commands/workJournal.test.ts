import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../cli.ts";
import { OPERATOR } from "../core/address.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { holdLock } from "../core/files/lock.ts";
import { registerSessions } from "../registry/testRegistry.ts";
import { MEMORY, Store } from "../store/db.ts";
import { canonicalJson } from "../store/eventCodec.ts";
import { sendMessage } from "../store/messages/messages.ts";
import { RENAME_KIND } from "../store/recorded.ts";
import { renameEventKey } from "../store/renames.ts";
import { withStore } from "../store/testStore.ts";
import { StoreError } from "../store/types.ts";
import { takeAs } from "../store/work-records/testWork.ts";
import { blockWork, takeWork, unblockWork } from "../store/work-records/work.ts";
import { runCli } from "../testCli.ts";
import { localItems, validate } from "../work/journal.ts";
import { cursorPath } from "../work/sync.ts";
import { commit, GAME, git, IDS, KIT, liveFixture, liveIo, workFile } from "../work/testLive.ts";
import { classify } from "./args.ts";
const OPERATOR_ACTOR = { conversation: null, address: OPERATOR };

/** Two clones of one project sharing one bare origin; `workSync` enables work sync. */
async function fixture(workSync: boolean) {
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
    // The operator: a plain shell with no session.
    const invoke = (...args: string[]) =>
      runCli(
        cwd,
        { ...process.env, CLAUDE_CODE_SESSION_ID: undefined, CODEX_THREAD_ID: undefined },
        ["--format=json", ...args],
      );
    async function ok(...args: string[]) {
      const result = await invoke(...args);
      expect(result.err).toBe("");
      expect(result.code).toBe(0);
      return JSON.parse(result.out);
    }
    /** Record work events in this clone's store, without the sync a work command runs. */
    const record = (write: (store: Store) => void) => {
      withStore(loadLayout(cwd), (store) => {
        write(store);
      });
    };
    const ref = (id: string) => ({ id, repository: "sample" });
    return {
      block: (id: string) =>
        record((store) =>
          blockWork(store, OPERATOR_ACTOR, { owner: null, reason: "Paused", ref: ref(id) }),
        ),
      cwd,
      git: (...args: string[]) => git(cwd, ...args),
      invoke,
      ok,
      /** An event of the former `work ready`, which published journals hold. */
      ready: (id: string) =>
        record((store) =>
          store.append({
            actor: OPERATOR_ACTOR,
            key: `work.ready:sample:${id}:fixture`,
            kind: "work.ready",
            payload: ref(id),
          }),
        ),
      start: (id: string, parent: string | null = null) =>
        record((store) =>
          takeAs(store, OPERATOR_ACTOR, {
            owner: "sample",
            parent: parent === null ? null : ref(parent),
            ref: ref(id),
          }),
        ),
      unblock: (id: string) =>
        record((store) => unblockWork(store, OPERATOR_ACTOR, { ref: ref(id) })),
    };
  };
  const a = clone("first");
  writeFileSync(join(a.cwd, ".gitignore"), "/.*-kit/\n.worktrees/\n");
  await a.ok("init", "--project", "sample");
  if (workSync) {
    const path = join(a.cwd, "coordination-kit.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    config.projects.sample.workSync = true;
    writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
  }
  mkdirSync(join(a.cwd, "docs", "work"), { recursive: true });
  for (let n = 1; n <= 5; n += 1) {
    const id = `sample-000${n}`;
    writeFileSync(join(a.cwd, "docs", "work", `${id}.md`), workFile(id, `Item ${n}`, "approved"));
  }
  a.git("add", "coordination-kit.json", ".gitignore", "docs");
  a.git("commit", "-m", "Set up");
  a.git("push", "origin", "main");
  const b = clone("second");
  await b.ok("init");
  return { a, b, cleanup: () => rmSync(scratch, { force: true, recursive: true }), scratch };
}
it("refuses a project that does not enable work sync before any Git work", async () => {
  const { a, cleanup, scratch } = await fixture(false);
  try {
    a.start("sample-0001");
    const refused = await a.invoke("work", "sync");
    expect(refused).toMatchObject({ code: 3, out: "" });
    expect(refused.err).toContain("work-sync-disabled");
    expect(refused.err).toContain("set projects.sample.workSync to true in coordination-kit.json");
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
it("exits 1 while another sync holds the lock and reads a cursor with a retired key", async () => {
  const { a, cleanup } = await fixture(true);
  try {
    a.start("sample-0001");
    const { varDir } = loadLayout(a.cwd);
    const lock = holdLock(join(varDir, "work-sync.lock"), { nonBlocking: true });
    const busy = await a.invoke("work", "sync");
    lock.release();
    expect(busy).toMatchObject({
      code: 1,
      err: "coordination-kit: sample: work-sync-busy: another work sync holds the lock\n",
      out: "",
    });
    // Work recorded during a sync is as transient.
    expect(classify(new StoreError("work-local-changed"))).toMatchObject({ exit: 1 });
    const { tip } = await a.ok("work", "sync");
    // A cursor written before `firstPushPending` was retired still reads, and loses the key.
    const cursor = cursorPath(varDir, "sample");
    const saved = JSON.parse(readFileSync(cursor, "utf8"));
    writeFileSync(cursor, JSON.stringify({ ...saved, firstPushPending: true }));
    expect(await a.ok("work", "sync")).toMatchObject({
      items: 1,
      tip,
      workspace: realpathSync(a.cwd),
    });
    expect(JSON.parse(readFileSync(cursor, "utf8"))).toEqual(saved);
  } finally {
    cleanup();
  }
});

it("refuses malformed cursors with sanitized domain errors", async () => {
  const { a, cleanup } = await fixture(true);
  try {
    const cursor = cursorPath(loadLayout(a.cwd).varDir, "sample");
    const marker = "cursor-private-marker";
    a.start("sample-0001");
    writeFileSync(cursor, `{"repository":"sample","marker":"${marker}"`);
    const transition = await a.invoke("work", "block", "sample-0001", "--reason", "Paused");
    expect(transition).toMatchObject({ code: 1, err: "" });
    expect(JSON.parse(transition.out).sync).toMatchObject({
      code: "work-cursor-invalid",
      status: "refused",
    });
    expect(transition.out).not.toContain(marker);
    const explicit = await a.invoke("work", "sync");
    expect(explicit.code).toBe(3);
    expect(explicit.err).toContain('"error":"work-cursor-invalid"');
    expect(explicit.err).not.toContain(marker);

    const valid = { repository: "sample", schema: 1, tip: null };
    const malformed: unknown[] = [
      null,
      [],
      { repository: "sample", schema: 1 },
      { ...valid, tip: "not-a-commit" },
      { ...valid, conflicts: "sample-0001" },
      { ...valid, conflicts: ["not a work ID"] },
      { ...valid, conflicts: ["sample-0001", "sample-0001"] },
    ];
    for (const value of malformed) {
      writeFileSync(cursor, JSON.stringify(value));
      // eslint-disable-next-line no-await-in-loop
      const result = await a.invoke("work", "sync");
      expect(result).toMatchObject({ code: 3, out: "" });
      expect(result.err).toContain('"error":"work-cursor-invalid"');
    }
  } finally {
    cleanup();
  }
}, 30_000);

it("keeps offline work, syncs two clones and holds a conflict until it is resolved", async () => {
  const { a, b, cleanup } = await fixture(true);
  const state = async (clone: typeof a, id: string) =>
    (await clone.ok("work", "show", id)).record.state as string;
  try {
    const url = a.git("remote", "get-url", "origin");
    a.git("remote", "set-url", "origin", `${url}-unavailable`);
    a.start("sample-0001");
    // A remote path that is no repository is a Git failure a retry repeats.
    const missing = await a.invoke("work", "sync");
    expect(missing.code).toBe(3);
    expect(missing.err).toContain('"error":"work-git-failed","reason":"git ls-remote: fatal:');
    a.git("remote", "set-url", "origin", url);
    await a.ok("work", "sync");
    await b.ok("work", "sync");
    expect(await state(b, "sample-0001")).toBe("started");
    a.block("sample-0001");
    const { tip } = await a.ok("work", "sync");
    expect(a.git("show", `${tip}:sample-0001.json`)).not.toContain("conversation");
    expect((await b.ok("work", "sync")).tip).toBe(tip);
    expect(await state(b, "sample-0001")).toBe("blocked");
    expect((await b.ok("work", "sync")).tip).toBe(tip);
    a.start("sample-0002");
    a.ready("sample-0002");
    b.start("sample-0002");
    b.block("sample-0002");
    b.unblock("sample-0002");
    await a.ok("work", "sync");
    b.start("sample-0003");
    b.start("sample-0004", "sample-0002");
    // Both clones started sample-0002: the conflict keeps the local form unpublished, holds its
    // dependent and stays reported until it is resolved. Only the conflict itself resolves.
    const result = await b.invoke("work", "sync");
    expect(result).toMatchObject({ code: 1, err: "" });
    const dependent = { code: "work-parent-conflict", id: "sample-0004" };
    expect(JSON.parse(result.out)).toMatchObject({
      conflicts: ["sample-0002"],
      invalid: [dependent],
      newJournal: null,
      resolved: [],
    });
    const again = await b.invoke("work", "sync");
    expect(again).toMatchObject({ code: 1, err: "" });
    expect(JSON.parse(again.out)).toMatchObject({
      conflicts: ["sample-0002"],
      invalid: [dependent],
    });
    await a.ok("work", "sync");
    expect(await state(a, "sample-0003")).toBe("started");
    expect(await state(a, "sample-0002")).toBe("started");
    expect(b.git("rev-parse", "refs/coordination-kit/work-base")).toBe(JSON.parse(result.out).tip);
    b.git("update-ref", "-d", "refs/remotes/origin/coordination-kit-work");
    b.git("gc", "--prune=now");
    const synced = await b.ok("work", "sync", "--resolve", "sample-0002=published");
    expect(synced).toMatchObject({ conflicts: [], resolved: ["sample-0002"] });
    const published = JSON.parse(b.git("show", `${synced.tip}:sample-0002.json`));
    expect(published.entries.map(({ kind }: { kind: string }) => kind)).toEqual([
      "work.started",
      "work.ready",
      "work.blocked",
      "work.unblocked",
    ]);
    expect(b.git("show", `${synced.tip}:sample-0004.json`)).toContain("sample-0002");
    expect(b.git("status", "--porcelain")).toBe("");
    expect(await b.ok("work", "sync")).toMatchObject({ conflicts: [], tip: synced.tip });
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
    b.start("sample-0005");
    const followed = await b.ok("work", "sync");
    expect(followed).toMatchObject({ conflicts: [], newJournal: fresh.newJournal });
    expect(b.git("rev-list", "--count", followed.tip)).toBe("2");
    expect((await b.ok("work", "sync")).newJournal).toBeNull();
    expect((await a.ok("work", "sync")).tip).toBe(followed.tip);
    expect(await state(a, "sample-0005")).toBe("started");
    // A restart that records another previous tip, or one that this clone does not hold, is refused.
    for (const previous of [tip, "b".repeat(40)]) {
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
        `Restart work journal\n\nCoordination-Kit-Previous-Tip: ${previous}`,
      );
      a.git("--git-dir", bare, "update-ref", "refs/heads/coordination-kit-work", restarted);
      // One clone at a time shares the scratch folder.
      // eslint-disable-next-line no-await-in-loop
      const refused = await b.invoke("work", "sync");
      expect(refused.code).toBe(3);
      expect(refused.err).toContain("work-journal-diverged");
    }
  } finally {
    cleanup();
  }
}, 30_000);
/** Enable work sync for the fixture's game and kit projects, committed in its root. */
function enableSync(f: ReturnType<typeof liveFixture>): void {
  const config = JSON.parse(readFileSync(join(f.root, "coordination-kit.json"), "utf8"));
  config.projects[GAME].workSync = true;
  config.projects[KIT].workSync = true;
  commit(f.root, "Enable work sync", { "coordination-kit.json": `${JSON.stringify(config)}\n` });
}

it("shares work and its released commit without assignments or private references", async () => {
  const id = "sk-0001";
  const files = { kit: { [id]: workFile(id, "Kit item", "approved") } };
  const a = liveFixture(files);
  const b = liveFixture(files);
  enableSync(a);
  enableSync(b);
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
      const code = await main(io, ["--format=json", "work", ...args]);
      expect(io.output().err).toBe("");
      expect(code).toBe(0);
      return JSON.parse(io.output().out);
    }
    await run(a, "take", id);
    await run(a, "block", id, "--reason", "private-reason");
    const { tip } = await run(a, "sync");
    expect(git(a.kit, "show", `${tip}:${id}.json`)).not.toMatch(
      /private-|conversation|session|conversation|work\.taken/,
    );
    commit(b.kit, "Older checkout", { [`docs/work/${id}.md`]: null });
    // A checkout without the work file on main does not import the item until it has it.
    expect(await run(b, "sync")).toMatchObject({ conflicts: [], invalid: [], items: 0, tip });
    commit(b.kit, "Catch up", { [`docs/work/${id}.md`]: files.kit[id]! });
    await run(b, "sync");
    expect((await run(b, "show", id)).record.state).toBe("blocked");
    expect((await run(b, "sync")).tip).toBe(tip);
    const released = commit(a.kit, "Finish", {
      [`docs/work/${id}.md`]: workFile(id, "Kit item", "done"),
    });
    git(a.kit, "push", "-q", "origin", "main");
    await run(a, "close", id);
    const closed = await run(a, "sync");
    // The message of a one-off session of the other clone closes with the item.
    const layout = loadLayout(b.root);
    const message = "00000000-0000-4000-8000-000000000001";
    withStore(layout, (store) =>
      sendMessage(store, OPERATOR_ACTOR, {
        body: "You have the item.",
        id: message,
        item: `${KIT}:${id}`,
        session: KIT,
        to: KIT,
      }),
    );
    expect((await run(b, "sync")).tip).toBe(closed.tip);
    expect(withStore(layout, (store) => store.index.get("messages", [message])!.state)).toBe(
      "closed",
    );
    expect((await run(b, "show", id)).record).toMatchObject({
      commit: released,
      finishedStatus: "done",
    });
  } finally {
    rmSync(a.base, { force: true, recursive: true });
    rmSync(b.base, { force: true, recursive: true });
  }
});

it("exports one lifecycle for work recorded under a former and the current project ID", () => {
  const store = Store.open(() => new Date(), MEMORY);
  try {
    const actor = { conversation: IDS.kit, address: KIT };
    const prior = { id: "sk-0001", repository: "old-kit" };
    const current = { id: prior.id, repository: KIT };
    takeAs(store, actor, { owner: KIT, parent: null, ref: prior });
    takeAs(store, actor, { owner: KIT, parent: null, ref: current });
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
    const step = { from: "old-kit", kind: "project", to: KIT } as const;
    store.append({ actor, key: renameEventKey(step), kind: RENAME_KIND, payload: { ...step } });
    const items = localItems(store, KIT);
    validate(items, KIT, "the local store");
    expect(items.get(current.id)?.entries.map(({ kind }) => kind)).toEqual([
      "work.started",
      "work.finished",
    ]);
  } finally {
    store.close();
  }
});

it("keeps a journal branch per project for projects sharing a checkout", async () => {
  const fixture = liveFixture();
  try {
    commit(fixture.root, "Add two projects", {
      "projects/alpha/docs/work/al-0001.md": workFile("al-0001", "Alpha item", "approved"),
      "projects/beta/docs/work/be-0001.md": workFile("be-0001", "Beta item", "approved"),
      "coordination-kit.json": `${JSON.stringify({
        projects: {
          alpha: { path: "projects/alpha", workSync: true },
          beta: { path: "projects/beta", workSync: true },
          "game-coordinator": { path: ".", short: "coord" },
          [GAME]: {
            defaultRole: "tech",
            name: "Sample",
            short: "sample",
            path: `../${GAME}`,
            roles: ["art", "tech"],
            workSync: true,
          },
          [KIT]: { path: `../${KIT}`, short: "kit", workSync: true },
        },
        schema: 4,
      })}\n`,
    });
    const bare = join(fixture.base, "origin");
    git(fixture.base, "init", "--bare", "-b", "main", bare);
    git(fixture.root, "remote", "add", "origin", bare);
    git(fixture.root, "config", "user.name", "Test");
    git(fixture.root, "config", "user.email", "test@example.test");
    async function run(cwd: string, ...args: string[]) {
      const io = liveIo(fixture, cwd);
      const code = await main(io, ["--format=json", "work", ...args]);
      expect(io.output().err).toBe("");
      expect(code).toBe(0);
      return JSON.parse(io.output().out);
    }
    const alpha = join(fixture.root, "projects", "alpha");
    registerSessions(loadLayout(fixture.root), [
      { conversation: IDS.kit.replace(/a1$/u, "b1"), address: "alpha" },
      { conversation: IDS.kit.replace(/a1$/u, "b2"), address: "beta" },
    ]);
    await run(alpha, "take", "al-0001");
    await run(fixture.root, "take", "beta:be-0001");
    const first = await run(alpha, "sync");
    expect(first).toMatchObject({ items: 1, repository: "alpha" });
    const second = await run(fixture.root, "sync", "beta");
    expect(second).toMatchObject({ items: 1, repository: "beta" });
    expect(
      git(bare, "for-each-ref", "--format=%(refname)", "refs/heads/coordination-kit-work*"),
    ).toBe("refs/heads/coordination-kit-work-alpha\nrefs/heads/coordination-kit-work-beta");
    expect(git(bare, "ls-tree", "--name-only", "coordination-kit-work-alpha")).toBe("al-0001.json");
    expect(git(bare, "show", "coordination-kit-work-beta:be-0001.json")).toContain(
      '"crew":"coordination-kit/operator"',
    );
    expect((await run(alpha, "sync")).tip).toBe(first.tip);
  } finally {
    rmSync(fixture.base, { force: true, recursive: true });
  }
});

describe("work sync against the work file on main", () => {
  /** Two checkouts of `project` sharing one origin, each starting with `files` on main. */
  function pair(project: "game" | "kit", files: Record<string, string>) {
    const a = liveFixture({ [project]: files });
    const b = liveFixture({ [project]: files });
    enableSync(a);
    enableSync(b);
    const bare = join(a.base, "origin");
    git(a.base, "init", "--bare", "-b", "main", bare);
    for (const f of [a, b]) {
      git(f[project], "remote", "add", "origin", bare);
      git(f[project], "config", "user.name", "Test");
      git(f[project], "config", "user.email", "test@example.test");
    }
    const session = project === "kit" ? IDS.kit : IDS.tech;
    async function work(f: typeof a, ...args: string[]) {
      const io = liveIo(f, f[project], session);
      const code = await main(io, ["--format=json", "work", ...args]);
      expect(io.output().err).toBe("");
      return { code, json: JSON.parse(io.output().out) };
    }
    /** A work command expected to refuse: its exit and stderr. */
    async function refused(f: typeof a, ...args: string[]) {
      const io = liveIo(f, f[project], session);
      const code = await main(io, ["--format=json", "work", ...args]);
      return { code, err: io.output().err };
    }
    /**
     * Run `action` with the remote behind an SSH command that fails as an unreachable host or as
     * refused credentials do.
     */
    async function failing<T>(
      f: typeof a,
      failure: "denied" | "unreachable",
      action: () => Promise<T>,
    ): Promise<T> {
      const ssh = join(f.base, `ssh-${failure}`);
      const message =
        failure === "denied"
          ? "git@remote.invalid: Permission denied (publickey)."
          : "ssh: connect to host remote.invalid port 22: Connection refused";
      writeFileSync(ssh, `#!/bin/sh\necho '${message}' >&2\nexit 255\n`, { mode: 0o755 });
      git(f[project], "config", "core.sshCommand", ssh);
      git(f[project], "remote", "set-url", "origin", "git@remote.invalid:origin.git");
      try {
        return await action();
      } finally {
        git(f[project], "remote", "set-url", "origin", bare);
        git(f[project], "config", "--unset", "core.sshCommand");
      }
    }
    return {
      a,
      b,
      bare,
      cleanup() {
        rmSync(a.base, { force: true, recursive: true });
        rmSync(b.base, { force: true, recursive: true });
      },
      failing,
      refused,
      work,
    };
  }

  it("refuses an item whose owner differs from the work file's owner on main", async () => {
    const id = "sg-0001";
    const tech = workFile(id, "Game item", "approved", { role: "tech" });
    const { a, b, cleanup, work } = pair("game", { [id]: tech });
    try {
      expect((await work(a, "take", id)).code).toBe(0);
      expect((await work(a, "sync")).code).toBe(0);
      commit(b.game, "Reassign to art", {
        [`docs/work/${id}.md`]: workFile(id, "Game item", "approved", { role: "art" }),
      });
      expect(await work(b, "sync")).toMatchObject({
        code: 1,
        json: { conflicts: [], invalid: [{ code: "work-file-mismatch", id }] },
      });
      commit(b.game, "Reassign to tech", { [`docs/work/${id}.md`]: tech });
      expect(await work(b, "sync")).toMatchObject({ code: 0, json: { conflicts: [] } });
    } finally {
      cleanup();
    }
  });

  it("refuses a finished item whose disposition differs from the work file's status", async () => {
    const id = "sk-0001";
    const { a, b, cleanup, refused, work } = pair("kit", {
      [id]: workFile(id, "Kit item", "approved"),
    });
    const cancelled = workFile(id, "Kit item", "cancelled");
    try {
      expect((await work(a, "take", id)).code).toBe(0);
      commit(a.kit, "Cancel", { [`docs/work/${id}.md`]: cancelled });
      expect((await work(a, "close", id)).code).toBe(0);
      expect((await work(a, "sync")).code).toBe(0);
      expect(await work(b, "sync")).toMatchObject({
        code: 1,
        json: { conflicts: [], invalid: [{ code: "work-file-mismatch", id }] },
      });
      // A mismatch is no conflict: `--resolve` does not settle it, the work file does.
      expect((await refused(b, "sync", "--resolve", `${id}=published`)).err).toContain(
        "work-resolve-unneeded",
      );
      commit(b.kit, "Cancel", { [`docs/work/${id}.md`]: cancelled });
      expect(await work(b, "sync")).toMatchObject({
        code: 0,
        json: { conflicts: [], invalid: [] },
      });
      expect((await work(b, "show", id)).json.record.finishedStatus).toBe("cancelled");
    } finally {
      cleanup();
    }
  });

  it("keeps both offline starts and reports the conflict until it is resolved", async () => {
    const id = "sk-0001";
    const { a, b, cleanup, failing, work } = pair("kit", {
      [id]: workFile(id, "Kit item", "approved"),
    });
    const cancelled = workFile(id, "Kit item", "cancelled");
    try {
      // Offline, each start is recorded and its sync waits for the next one.
      const pending = {
        code: 0,
        json: { sync: { code: "work-remote-unreachable", status: "pending" } },
      };
      expect(await failing(b, "unreachable", () => work(b, "take", id))).toMatchObject(pending);
      expect(await failing(a, "unreachable", () => work(a, "take", id))).toMatchObject(pending);
      expect((await work(a, "show", id)).json.record.state).toBe("started");
      commit(a.kit, "Cancel", { [`docs/work/${id}.md`]: cancelled });
      expect(await work(a, "close", id)).toMatchObject({
        code: 0,
        json: { sync: { conflicts: [], status: "synced" } },
      });
      commit(b.kit, "Cancel", { [`docs/work/${id}.md`]: cancelled });
      const held = { code: 1, json: { conflicts: [id], invalid: [], resolved: [] } };
      expect(await work(b, "sync")).toMatchObject(held);
      expect(await work(b, "sync")).toMatchObject(held);
      expect((await work(b, "show", id)).json.record.state).toBe("started");
      expect(await work(b, "sync", "--resolve", `${id}=published`)).toMatchObject({
        code: 0,
        json: { conflicts: [], resolved: [id] },
      });
      expect((await work(b, "show", id)).json.record).toMatchObject({
        finishedStatus: "cancelled",
        state: "finished",
      });
      expect(await work(b, "sync")).toMatchObject({ code: 0, json: { conflicts: [] } });
      expect(await work(a, "sync")).toMatchObject({ code: 0, json: { conflicts: [] } });
    } finally {
      cleanup();
    }
  });

  it("keeps a start whose sync conflicts and exits 1, then resolves it either way", async () => {
    const id = "sk-0001";
    const { a, b, bare, cleanup, failing, refused, work } = pair("kit", {
      [id]: workFile(id, "Kit item", "approved"),
    });
    try {
      expect((await work(b, "take", id)).json.sync).toMatchObject({ status: "synced" });
      await failing(a, "unreachable", () => work(a, "take", id));
      expect(await work(a, "take", id)).toMatchObject({
        code: 1,
        json: { duplicate: true, sync: { conflicts: [id], status: "problems" } },
      });
      expect((await work(a, "show", id)).json.record.state).toBe("started");
      const unneeded = await refused(a, "sync", "--resolve", "sk-0002=local");
      expect(unneeded.code).toBe(3);
      expect(unneeded.err).toContain('"error":"work-resolve-unneeded","reason":"sk-0002 is not');
      // A resolution whose publish fails stays held until a later sync publishes it.
      const hook = join(bare, "hooks", "pre-receive");
      writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const declined = await refused(a, "sync", "--resolve", `${id}=local`);
      expect(declined.code).toBe(3);
      expect(declined.err).toContain('"error":"work-git-failed","reason":"git push: error:');
      expect(await work(a, "sync")).toMatchObject({ code: 1, json: { conflicts: [id] } });
      rmSync(hook);
      // The local form replaces the published one; the other clone now conflicts.
      const local = await work(a, "sync", "--resolve", `${id}=local`);
      expect(local).toMatchObject({ code: 0, json: { conflicts: [], resolved: [id] } });
      expect(await work(b, "sync")).toMatchObject({ code: 1, json: { conflicts: [id] } });
      const published = await work(b, "sync", "--resolve", `${id}=published`);
      expect(published).toMatchObject({ code: 0, json: { resolved: [id], tip: local.json.tip } });
      expect(await work(b, "sync")).toMatchObject({ code: 0, json: { conflicts: [] } });
      expect(await work(a, "sync")).toMatchObject({ code: 0, json: { tip: local.json.tip } });
    } finally {
      cleanup();
    }
  });

  it("fetches and reconciles again when the journal branch moves during a push", async () => {
    const [first, second] = ["sk-0001", "sk-0002"];
    const { a, bare, cleanup, work } = pair("kit", {
      [first]: workFile(first, "First", "approved"),
      [second]: workFile(second, "Second", "approved"),
    });
    const hook = join(a.kit, ".git", "hooks", "pre-push");
    mkdirSync(dirname(hook));
    const count = join(a.base, "moves");
    /** Move the remote journal branch before each of the next `limit` pushes. */
    function moves(limit: number) {
      rmSync(count, { force: true });
      const remote = `git -c user.name=Test -c user.email=test@example.test --git-dir='${bare}'`;
      writeFileSync(
        hook,
        [
          "#!/bin/sh",
          `n=$(cat '${count}' 2>/dev/null || echo 0)`,
          `[ "$n" -ge ${limit} ] && exit 0`,
          `echo $((n + 1)) > '${count}'`,
          `tip=$(${remote} rev-parse refs/heads/coordination-kit-work) || exit 0`,
          `moved=$(${remote} commit-tree "$tip^{tree}" -p "$tip" -m Moved)`,
          `${remote} update-ref refs/heads/coordination-kit-work "$moved"`,
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
    }
    const cursor = () =>
      readdirSync(join(a.root, ".coordination-kit"))
        .filter((name) => name.startsWith("work-sync-"))
        .map((name) => JSON.parse(readFileSync(join(a.root, ".coordination-kit", name), "utf8")))
        .find((saved) => saved.repository === KIT);
    const head = () => git(bare, "rev-parse", "coordination-kit-work");
    try {
      expect((await work(a, "take", first)).json.sync).toMatchObject({ status: "synced" });
      moves(1);
      const raced = await work(a, "take", second);
      expect(raced).toMatchObject({ code: 0, json: { sync: { status: "synced" } } });
      expect(head()).toBe(raced.json.sync.tip);
      expect(git(bare, "rev-list", "--count", "coordination-kit-work")).toBe("3");
      expect(cursor()).toEqual({ repository: KIT, schema: 1, tip: raced.json.sync.tip });
      // A branch that moves before every attempt leaves the sync pending.
      moves(3);
      expect(await work(a, "block", second, "--reason", "Waiting")).toMatchObject({
        code: 0,
        json: { sync: { code: "work-push-unconfirmed", status: "pending" } },
      });
      expect(cursor().tip).not.toBe(head());
      rmSync(hook);
      const synced = await work(a, "sync");
      expect(synced).toMatchObject({ code: 0, json: { conflicts: [] } });
      expect(head()).toBe(synced.json.tip);
      expect(cursor()).toEqual({ repository: KIT, schema: 1, tip: synced.json.tip });
    } finally {
      cleanup();
    }
  });

  it("records a transition whose remote refuses the credentials and exits 1", async () => {
    const id = "sk-0001";
    const { a, cleanup, failing, work } = pair("kit", {
      [id]: workFile(id, "Kit item", "approved"),
    });
    try {
      expect(await failing(a, "denied", () => work(a, "take", id))).toMatchObject({
        code: 1,
        json: { sync: { code: "work-remote-denied", status: "refused" } },
      });
      expect((await work(a, "show", id)).json.record.state).toBe("started");
      const io = liveIo(a, a.kit, IDS.kit);
      const code = await failing(a, "denied", () => main(io, ["--format=json", "work", "sync"]));
      expect(code).toBe(3);
      expect(io.output().err).toContain("work-remote-denied");
    } finally {
      cleanup();
    }
  });

  it("reports an item whose work file breaks the field rules and syncs the rest", async () => {
    const [first, second] = ["sk-0001", "sk-0002"];
    const { a, b, cleanup, work } = pair("kit", {
      [first]: workFile(first, "First", "approved"),
      [second]: workFile(second, "Second", "approved"),
    });
    try {
      expect((await work(a, "take", first)).code).toBe(0);
      expect((await work(a, "take", second)).code).toBe(0);
      expect((await work(a, "sync")).code).toBe(0);
      commit(b.kit, "Break the owner", {
        [`docs/work/${first}.md`]: workFile(first, "First", "approved", {
          role: "Not An Address",
        }),
      });
      const { code, json } = await work(b, "sync");
      expect(code).toBe(1);
      expect(json).toMatchObject({
        conflicts: [],
        invalid: [{ code: "field-invalid", id: first }],
      });
      expect(json.invalid[0].message).toContain("role must");
      expect((await work(b, "show", second)).json.record.state).toBe("started");
    } finally {
      cleanup();
    }
  });
});

it("refuses malformed journal JSON with sanitized domain errors", async () => {
  const { a, cleanup } = await fixture(true);
  try {
    a.start("sample-0001");
    const { tip } = await a.ok("work", "sync");
    const marker = "journal-private-marker";
    let parent = tip;
    for (const raw of ["null", "[]", `{"entries":${marker}}`]) {
      const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
        cwd: a.cwd,
        encoding: "utf8",
        input: raw,
      }).trim();
      const tree = execFileSync("git", ["mktree"], {
        cwd: a.cwd,
        encoding: "utf8",
        input: `100644 blob ${blob}\tsample-0001.json\n`,
      }).trim();
      const broken = a.git("commit-tree", tree, "-p", parent, "-m", "Malformed journal");
      a.git("push", "origin", `${broken}:refs/heads/coordination-kit-work`);
      parent = broken;
      // eslint-disable-next-line no-await-in-loop
      const result = await a.invoke("work", "sync");
      expect(result).toMatchObject({ code: 3, out: "" });
      expect(result.err).toContain('"error":"work-journal-item-invalid"');
      expect(result.err).not.toContain(marker);
    }
    const transition = await a.invoke("work", "block", "sample-0001", "--reason", "Paused");
    expect(transition).toMatchObject({ code: 1, err: "" });
    expect(JSON.parse(transition.out).sync).toMatchObject({
      code: "work-journal-item-invalid",
      status: "refused",
    });
    expect(transition.out).not.toContain(marker);
  } finally {
    cleanup();
  }
}, 30_000);

it("restarts from an old journal whose items break the current rules", async () => {
  const { a, cleanup } = await fixture(true);
  try {
    a.start("sample-0001");
    await a.ok("work", "sync");
    // A journal published under earlier rules: an item whose ID is not a work ID.
    const item = {
      entries: [
        {
          at: "2026-11-01T00:00:00.000Z",
          data: { owner: "sample" },
          kind: "work.started",
          crew: "sample",
        },
      ],
      id: "dns-renewal",
      repository: "sample",
      schema: 1,
    };
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: a.cwd,
      encoding: "utf8",
      input: `${canonicalJson(item)}\n`,
    }).trim();
    const tree = execFileSync("git", ["mktree"], {
      cwd: a.cwd,
      encoding: "utf8",
      input: `100644 blob ${blob}\tdns-renewal.json\n`,
    }).trim();
    const old = a.git("commit-tree", tree, "-m", "Synchronize work journal");
    const cursor = cursorPath(loadLayout(a.cwd).varDir, "sample");
    const saved = JSON.parse(readFileSync(cursor, "utf8"));
    writeFileSync(cursor, JSON.stringify({ ...saved, tip: old }));
    // The branch and the base pin are gone; the old journal's objects remain.
    a.git("push", "origin", ":coordination-kit-work");
    a.git("update-ref", "-d", "refs/coordination-kit/work-base");
    const fresh = await a.ok("work", "sync");
    expect(fresh).toMatchObject({
      conflicts: [],
      invalid: [],
      items: 1,
      newJournal: { previousTip: old },
    });
    expect(a.git("ls-tree", "--name-only", fresh.tip)).toBe("sample-0001.json");
    // A cursor tip this clone does not hold counts as no tip: the sync runs as a first sync.
    writeFileSync(cursor, JSON.stringify({ ...saved, tip: `${"0".repeat(39)}1` }));
    expect(await a.ok("work", "sync")).toMatchObject({
      conflicts: [],
      newJournal: null,
      tip: fresh.tip,
    });
  } finally {
    cleanup();
  }
});

it("neither shares nor reports an item whose work file left the default branch", async () => {
  const { a, cleanup } = await fixture(true);
  try {
    a.start("sample-0001");
    a.start("sample-0002");
    a.git("rm", "-q", "docs/work/sample-0002.md");
    a.git("commit", "-q", "-m", "Remove sample-0002");
    const synced = await a.ok("work", "sync");
    expect(synced).toMatchObject({ conflicts: [], invalid: [], items: 1 });
    expect(a.git("ls-tree", "--name-only", synced.tip)).toBe("sample-0001.json");
    const refused = await a.invoke("work", "sync", "--resolve", "sample-0002=published");
    expect(refused.code).toBe(3);
    expect(refused.err).toContain("work-resolve-unneeded");
    expect(await a.ok("work", "sync")).toMatchObject({
      conflicts: [],
      invalid: [],
      tip: synced.tip,
    });
  } finally {
    cleanup();
  }
});

it("ends the one-off session of an item that another clone closed", async () => {
  const { a, b, cleanup } = await fixture(true);
  try {
    const conversation = "00000000-0000-4000-8000-0000000000fa";
    const [first, second] = ["sample-0001", "sample-0002"].map((id) => ({
      address: `sample/${id}`,
      conversation: conversation.replace(/fa$/, id.slice(-2)),
      harness: "claude" as const,
      name: id,
    }));
    const layout = loadLayout(b.cwd);
    registerSessions(layout, [first!, second!]);
    withStore(layout, (store) => {
      for (const session of [first!, second!]) {
        takeWork(store, session, {
          holder: null,
          owner: "sample",
          parent: null,
          ref: { id: session.name, repository: "sample" },
          session,
        });
      }
    });
    const { tip } = await b.ok("work", "sync");
    // The journal names the role, which every clone has.
    const shared = JSON.parse(b.git("show", `${tip}:sample-0002.json`));
    expect(shared.entries).toMatchObject([{ crew: "sample", kind: "work.started" }]);

    await a.ok("work", "sync");
    const file = join(a.cwd, "docs/work/sample-0001.md");
    writeFileSync(file, workFile("sample-0001", "Item 1", "cancelled"));
    a.git("commit", "-aqm", "Cancel");
    a.git("push", "-q", "origin", "main");
    await a.ok("work", "close", "sample-0001");
    b.git("pull", "-q", "origin", "main");
    // The CLI that the stop would run is missing here, so the warning shows what it ends.
    const synced = await b.invoke("work", "sync");
    expect(synced.code).toBe(0);
    expect(synced.err).toMatch(/^coordination-kit: warning: .*still runs/);
    expect(synced.err).toContain("Run session stop sample/sample-0001 --harness claude\n");
    expect(synced.err).not.toContain("sample-0002");
    // The next command looks again, whichever it is.
    const later = await b.invoke("work", "drop", "sample-0002");
    expect(later.err).toContain("Run session stop sample/sample-0001 --harness claude\n");
    expect(later.err).toContain("Run session stop sample/sample-0002 --harness claude\n");
  } finally {
    cleanup();
  }
});
