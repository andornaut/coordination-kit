import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { main } from "../cli.ts";
import { MEMORY, Store } from "../store/db.ts";
import {
  approveProjectReview,
  proposeProjectTask,
  readyProjectTask,
  startProjectTask,
} from "../store/projects/tasks.ts";
import { git, IDS, KIT, liveFixture, liveIo, workFile } from "../work/testLive.ts";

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
          env: { ...process.env, CODEX_THREAD_ID: "00000000-0000-4000-8000-000000000001" },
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
    const propose = (id: string, title = id) =>
      ok(
        "task",
        "propose",
        id,
        "--owner",
        "builder",
        "--title",
        title,
        "--scope",
        "Test the journal",
      );
    return { cwd, git: (...args: string[]) => git(cwd, ...args), invoke, ok, propose };
  };
  const a = clone("first");
  await a.ok("init", "--project", "sample", "--role", "builder", "--review", "off");
  a.git("add", "coordination-kit.json", ".gitignore");
  a.git("commit", "-m", "Set up");
  a.git("push", "origin", "main");
  const b = clone("second");
  await b.ok("init");
  return { a, b, cleanup: () => rmSync(scratch, { force: true, recursive: true }), scratch };
}
it("keeps offline work, syncs two clones, compacts and rejects conflicting claims", async () => {
  const { a, b, cleanup } = await fixture();
  try {
    a.git("remote", "rename", "origin", "unavailable");
    await a.propose("old-id");
    await a.ok("work", "migrate");
    await a.ok("work", "migrate");
    expect((await a.invoke("work", "sync")).code).toBe(1);
    a.git("remote", "rename", "unavailable", "origin");
    await a.ok("work", "sync");
    await b.ok("work", "migrate");
    await b.ok("work", "sync");
    expect((await b.ok("task", "show", "old-id")).task.state).toBe("proposed");
    await a.ok("task", "start", "old-id");
    await a.ok("task", "close", "old-id", "--as", "cancelled", "--reason", "No longer needed");
    expect((await a.ok("work", "compact")).receipts).toBe(1);
    const tip = (await a.ok("work", "sync")).tip;
    expect(a.git("show", `${tip}:old-id.json`)).not.toContain("nativeId");
    expect(a.git("show", `${tip}:old-id.json`)).not.toContain("project-task.started");
    expect((await b.ok("work", "sync")).tip).toBe(tip);
    expect((await b.ok("task", "show", "old-id")).task.state).toBe("cancelled");
    expect((await b.ok("work", "sync")).tip).toBe(tip);
    await a.propose("claim", "Left");
    await b.propose("claim", "Right");
    await a.ok("work", "sync");
    await b.propose("unrelated");
    const result = await b.invoke("work", "sync");
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out).conflicts).toEqual(["claim"]);
    await a.ok("work", "sync");
    expect((await a.ok("task", "show", "unrelated")).task.title).toBe("unrelated");
    expect((await a.ok("task", "show", "claim")).task.title).toBe("Left");
    expect(b.git("rev-parse", "refs/coordination-kit/work-base")).toBe(JSON.parse(result.out).tip);
    b.git("update-ref", "-d", "refs/remotes/origin/coordination-kit-work");
    b.git("gc", "--prune=now");
    expect(JSON.parse((await b.invoke("work", "sync")).out).conflicts).toEqual(["claim"]);
    expect((await b.ok("task", "show", "claim")).task.title).toBe("Right");
    expect(b.git("status", "--porcelain")).toBe("");
  } finally {
    cleanup();
  }
});
it("imports a complete offline legacy archive once and preserves the exact candidate approval", async () => {
  const { a, b, cleanup, scratch } = await fixture();
  const store = Store.open(() => new Date(), MEMORY);
  try {
    const actor = { nativeId: "github-account:42", role: "builder" };
    const id = "issue-123";
    proposeProjectTask(store, actor, { id, owner: "builder", scope: "Test", title: "Existing" });
    startProjectTask(store, actor, id);
    const headSha = "b".repeat(40);
    const ready = readyProjectTask(store, actor, id, {
      baseSha: "a".repeat(40),
      branch: "topic",
      evidence: "checks",
      headSha,
      policySha: "c".repeat(64),
      review: "chat",
      summary: "tested",
    });
    approveProjectReview(store, actor, id, headSha, { kind: "user-decision", ref: "decision:42" });
    const batch = {
      events: store.events(),
      nonce: "00000000-0000-4000-8000-000000000001",
      parent: 0,
      project: "sample",
    };
    const body = `<!-- coordination-kit:tasks:v1\n${Buffer.from(JSON.stringify(batch)).toString(
      "base64",
    )}\n-->`;
    const path = join(scratch, "archive.json");
    const archive = {
      comments: [{ body, id: 1, user: { id: 42 } }],
      count: 1,
      issue: 99,
      project: "sample",
      writers: [42],
    };
    writeFileSync(path, JSON.stringify({ ...archive, count: 2 }));
    expect((await a.invoke("work", "migrate", "--archive", path)).code).toBe(1);
    writeFileSync(path, JSON.stringify(archive));
    await a.ok("work", "migrate", "--archive", path);
    await a.ok("work", "migrate", "--archive", path);
    await a.ok("work", "sync");
    await b.ok("work", "migrate");
    await b.ok("work", "sync");
    expect((await b.ok("task", "show", id)).task.reviewApproval).toMatchObject({
      candidateRevision: ready.task.candidateRevision,
      headSha,
      ref: "decision:42",
    });
  } finally {
    store.close();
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
    await run(
      a,
      "evidence",
      id,
      "--stage",
      "implemented",
      "--sha",
      "aaaaaaa",
      "--ref",
      "private-evidence",
    );
    await run(a, "migrate");
    const { tip } = await run(a, "sync");
    expect(git(a.kit, "show", `${tip}:${id}.json`)).not.toMatch(/private-|nativeId|dispatch/);
    await run(b, "migrate");
    await run(b, "sync");
    expect((await run(b, "show", id)).record.evidence).toMatchObject([{ sha: "aaaaaaa" }]);
    expect((await run(b, "sync")).tip).toBe(tip);
    await run(a, "evidence", id, "--stage", "verified", "--sha", "bbbbbbb");
    await run(b, "evidence", id, "--stage", "published", "--sha", "ccccccc");
    await run(a, "sync");
    const union = await run(b, "sync");
    expect((await run(a, "sync")).tip).toBe(union.tip);
    expect((await run(b, "sync")).tip).toBe(union.tip);
  } finally {
    rmSync(a.base, { force: true, recursive: true });
    rmSync(b.base, { force: true, recursive: true });
  }
});
