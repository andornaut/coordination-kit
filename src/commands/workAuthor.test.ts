// Who started an item, across clones of one project that share its work through a local remote.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { main } from "../cli.ts";
import { canonicalJson } from "../store/eventCodec.ts";
import { type Journal, validate } from "../work/journal.ts";
import { commit, git, IDS, KIT, liveFixture, liveIo, workFile } from "../work/testLive.ts";

type Person = { readonly email?: string; readonly name?: string };
const ADA: Person = { email: "ada@example.com", name: "Ada Example" };
const GRACE: Person = { email: "grace@example.com", name: "Grace Example" };
const ID = "sk-0001";
const ITEM = `${KIT}:${ID}`;

/** One clone per person, all of one kit whose items `sk-0001` and `sk-0002` are approved. */
function clones(people: readonly Person[], workSync = true) {
  const files = {
    kit: {
      [ID]: workFile(ID, "Kit item", "approved"),
      "sk-0002": workFile("sk-0002", "Other item", "approved"),
    },
  };
  const fixtures = people.map(() => liveFixture(files));
  const bare = join(fixtures[0]!.base, "origin");
  git(fixtures[0]!.base, "init", "--bare", "-b", "main", bare);
  const made = fixtures.map((f, index) => {
    const path = join(f.root, "coordination-kit.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    config.projects[KIT].workSync = workSync;
    commit(f.root, "Set work sync", { "coordination-kit.json": `${JSON.stringify(config)}\n` });
    git(f.kit, "remote", "add", "origin", bare);
    for (const [field, value] of Object.entries(people[index]!)) {
      git(f.kit, "config", `user.${field}`, value);
    }
    async function text(...args: string[]) {
      const io = liveIo(f, f.kit, IDS.kit);
      const code = await main(io, ["work", ...args]);
      return { code, ...io.output() };
    }
    async function json(...args: string[]) {
      const result = await text(...args, "--format=json");
      expect(result.err).toBe("");
      return { code: result.code, ...JSON.parse(result.out) };
    }
    return { f, json, text };
  });
  const cleanup = () => {
    for (const { base } of fixtures) {
      rmSync(base, { force: true, recursive: true });
    }
  };
  const published = (id = ID) =>
    JSON.parse(git(bare, "show", `coordination-kit-work:${id}.json`)).entries;
  return { bare, cleanup, made, published };
}

/** Run `action` with the remote behind an SSH command that fails as an unreachable host does. */
async function offline<T>(kit: string, calls: string, action: () => Promise<T>): Promise<T> {
  const ssh = `${calls}-ssh`;
  const url = git(kit, "remote", "get-url", "origin");
  writeFileSync(
    ssh,
    `#!/bin/sh\necho call >> '${calls}'\necho 'ssh: Connection refused' >&2\nexit 255\n`,
    { mode: 0o755 },
  );
  git(kit, "config", "core.sshCommand", ssh);
  // Without it Git first runs the command to learn its variant.
  git(kit, "config", "ssh.variant", "ssh");
  git(kit, "remote", "set-url", "origin", "git@remote.invalid:origin.git");
  try {
    return await action();
  } finally {
    git(kit, "remote", "set-url", "origin", url);
    git(kit, "config", "--unset", "core.sshCommand");
  }
}

const calls = (path: string) =>
  existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").length : 0;

it("warns of a start by another person before the take, which keeps the one start", async () => {
  const { cleanup, made, published } = clones([ADA, GRACE, { ...ADA, email: "ADA@example.com" }]);
  const [ada, grace, laptop] = made as [(typeof made)[0], (typeof made)[0], (typeof made)[0]];
  try {
    expect(await ada.json("take", ID)).toMatchObject({
      record: { startedBy: ADA },
      sync: { status: "synced" },
      warnings: [],
    });
    const [start] = published();
    expect(start).toMatchObject({ author: ADA, crew: KIT, kind: "work.started" });

    // Reads of the remote: `ls-remote` and `fetch`, once each.
    const log = join(grace.f.base, "reads");
    const pack = join(grace.f.base, "upload-pack");
    writeFileSync(pack, `#!/bin/sh\necho read >> '${log}'\nexec git-upload-pack "$@"\n`, {
      mode: 0o755,
    });
    git(grace.f.kit, "config", "remote.origin.uploadpack", pack);
    const taken = await grace.text("take", ID);
    expect(taken.err).toBe(
      `warning: ${ITEM}: started by Ada Example at ${start.at} (work-started-elsewhere)\n`,
    );
    expect(taken).toMatchObject({ code: 0, out: expect.stringContaining(` has ${ITEM}\n`) });
    expect(calls(log)).toBe(2);
    expect(await grace.json("take", ID)).toMatchObject({
      sync: { conflicts: [], status: "synced" },
      warnings: [
        {
          code: "work-started-elsewhere",
          message: `started by Ada Example at ${start.at}`,
          start: { at: start.at, author: ADA, role: KIT },
        },
      ],
    });
    expect((await grace.text("show", ID)).out).toContain("\nStarted by: Ada Example\n");
    expect((await grace.text("list")).out).toContain(", started by Ada Example: Kit item\n");
    expect((await ada.text("show", ID)).out).not.toContain("Started by");
    expect((await ada.text("list")).out).not.toContain("started by");

    // The same person on another machine, with the email in another case.
    expect(await laptop.json("take", ID)).toMatchObject({ code: 0, warnings: [] });

    // Every shared entry has its author and stays one entry in each clone.
    await grace.json("block", ID, "--reason", "Paused");
    await ada.json("unblock", ID);
    await ada.json("sync");
    await ada.json("unblock", ID);
    const { tip } = await grace.json("sync");
    expect((await ada.json("sync")).tip).toBe(tip);
    expect((await laptop.json("sync")).tip).toBe(tip);
    expect(
      published().map(({ author, kind }: { author: Person; kind: string }) => [kind, author.name]),
    ).toEqual([
      ["work.started", "Ada Example"],
      ["work.blocked", "Grace Example"],
      ["work.unblocked", "Ada Example"],
    ]);
  } finally {
    cleanup();
  }
});

it("shows the email of another person with the same name", async () => {
  const namesake = { ...ADA, email: "other@example.com" };
  const { cleanup, made } = clones([ADA, namesake]);
  const [ada, other] = made as [(typeof made)[0], (typeof made)[0]];
  try {
    await ada.json("take", ID);
    expect((await other.text("take", ID)).err).toContain(
      "started by Ada Example <ada@example.com>",
    );
    expect((await other.text("show", ID)).out).toContain("Ada Example <ada@example.com>\n");
  } finally {
    cleanup();
  }
});

it("starts without an author, whose entry reads as those of earlier versions", async () => {
  const { cleanup, made, published } = clones([{}, GRACE]);
  const [nameless, grace] = made as [(typeof made)[0], (typeof made)[0]];
  try {
    // Git may refuse to commit the journal without an identity; the start is recorded all the same.
    expect((await nameless.json("take", ID)).record).toMatchObject({
      startedBy: null,
      state: "started",
    });
    git(nameless.f.kit, "config", "user.name", "Later");
    git(nameless.f.kit, "config", "user.email", "later@example.com");
    await nameless.json("sync");
    git(nameless.f.kit, "config", "--remove-section", "user");
    const [start] = published();
    expect(Object.keys(start)).toEqual(["at", "crew", "data", "kind"]);
    // Started in this clone: nothing tells who it was.
    await nameless.json("drop", ID);
    expect(await nameless.json("take", ID)).toMatchObject({ warnings: [] });
    const taken = await grace.json("take", ID);
    expect(taken).toMatchObject({
      code: 0,
      sync: { status: "synced" },
      warnings: [
        {
          message: `started by ${KIT} in another clone at ${start.at}`,
          start: { at: start.at, author: null, role: KIT },
        },
      ],
    });
    expect(published()).toEqual([start]);
    // An assignment here never makes the imported start one of this clone.
    const again = await grace.json("take", ID);
    await grace.json("drop", ID);
    const retaken = await grace.json("take", ID);
    expect([again.warnings, retaken.warnings]).toEqual([taken.warnings, taken.warnings]);
    // The clone without an author cannot tell a named start of its own from another's, except that
    // it came from another clone.
    await grace.json("take", "sk-0002");
    expect((await nameless.json("take", "sk-0002")).warnings).toMatchObject([
      { code: "work-started-elsewhere", start: { author: GRACE } },
    ]);
  } finally {
    cleanup();
  }
});

it("takes an item while the remote is unreachable and says what it could not check", async () => {
  const { cleanup, made } = clones([ADA, GRACE]);
  const [ada, grace] = made as [(typeof made)[0], (typeof made)[0]];
  try {
    await ada.json("take", ID);
    const log = join(grace.f.base, "ssh-calls");
    const taken = await offline(grace.f.kit, log, () => grace.text("take", ID));
    expect(taken).toMatchObject({
      code: 0,
      err:
        `warning: ${ITEM}: could not check the published work, so someone else may have ` +
        "started this item (work-published-unchecked)\n",
      out: expect.stringContaining("Recorded here; the next work command shares it"),
    });
    expect(calls(log)).toBe(1);
    expect((await grace.json("show", ID)).record).toMatchObject({ startedBy: GRACE });
    // Both starts exist now: the next take names the published one, and the sync the conflict.
    expect(await grace.json("take", ID)).toMatchObject({
      code: 1,
      sync: { conflicts: [ID] },
      warnings: [{ code: "work-started-elsewhere", start: { author: ADA } }],
    });
    // Ada, in this clone, is told of the start that it holds.
    git(grace.f.kit, "config", "user.email", ADA.email!);
    expect(await grace.json("take", ID)).toMatchObject({
      warnings: [{ code: "work-started-elsewhere", start: { author: GRACE } }],
    });
  } finally {
    cleanup();
  }
});

it("refuses an item that another person closed", async () => {
  const { cleanup, made } = clones([ADA, GRACE]);
  const [ada, grace] = made as [(typeof made)[0], (typeof made)[0]];
  try {
    await ada.json("take", ID);
    commit(ada.f.kit, "Finish", { [`docs/work/${ID}.md`]: workFile(ID, "Kit item", "done") });
    git(ada.f.kit, "push", "-q", "origin", "main");
    await ada.json("close", ID);
    expect((await grace.text("take", ID)).err).toContain("work-finished");
  } finally {
    cleanup();
  }
});

it("records the author and warns of nothing in a project without work sync", async () => {
  const { bare, cleanup, made } = clones([ADA], false);
  const [ada] = made as [(typeof made)[0]];
  try {
    await ada.json("take", ID);
    git(ada.f.kit, "config", "user.name", GRACE.name!);
    git(ada.f.kit, "config", "user.email", GRACE.email!);
    expect(await ada.json("take", ID)).toMatchObject({
      record: { startedBy: ADA },
      sync: null,
      warnings: [],
    });
    expect((await ada.text("show", ID)).out).not.toContain("Started by");
    expect((await ada.text("list")).out).not.toContain("started by");
    expect(git(bare, "for-each-ref")).toBe("");
  } finally {
    cleanup();
  }
});

it("never warns of an authorless start that the operator recorded here", async () => {
  const { cleanup, made } = clones([{}]);
  const [{ f }] = made as [(typeof made)[0]];
  try {
    const operator = async (...args: string[]) => {
      const io = liveIo(f, f.kit);
      await main(io, ["work", ...args, "--format=json"]);
      expect(io.output().err).toBe("");
      return JSON.parse(io.output().out);
    };
    expect((await operator("take", ID)).warnings).toEqual([]);
    expect((await operator("take", ID)).warnings).toEqual([]);
    await operator("drop", ID);
    expect((await operator("take", ID)).warnings).toEqual([]);
  } finally {
    cleanup();
  }
});

it("names the author of each entry in the history", async () => {
  const { cleanup, made } = clones([ADA, GRACE]);
  const [ada, grace] = made as [(typeof made)[0], (typeof made)[0]];
  try {
    await ada.json("take", ID);
    await grace.json("sync");
    await grace.json("block", ID, "--reason", "Paused");
    const { out } = await grace.text("history", ID);
    expect(out).toContain(` started by ${KIT} (Ada Example)\n`);
    expect(out).toContain(` blocked by ${KIT} (Grace Example): Paused\n`);
    expect(
      (await grace.json("history", ID)).events.map(
        ({ payload }: { payload: { author?: Person } }) => payload.author,
      ),
    ).toEqual([ADA, GRACE]);
  } finally {
    cleanup();
  }
});

it("imports an entry without the secret-shaped field of its author", async () => {
  const { bare, cleanup, made, published } = clones([ADA, GRACE]);
  const [ada, grace] = made as [(typeof made)[0], (typeof made)[0]];
  const secret = `ghp_${"a".repeat(36)}`;
  try {
    await ada.json("take", ID);
    await ada.json("block", ID, "--reason", "Paused");
    // Publish the item again with a secret-shaped name, as another program could.
    const item = JSON.parse(git(bare, "show", `coordination-kit-work:${ID}.json`));
    for (const entry of item.entries) {
      entry.author.name = secret;
    }
    const raw = join(ada.f.base, "item.json");
    writeFileSync(raw, `${canonicalJson(item)}\n`);
    const blob = git(bare, "hash-object", "-w", raw);
    const tree = execFileSync("git", ["mktree"], {
      cwd: bare,
      encoding: "utf8",
      input: `100644 blob ${blob}\t${ID}.json\n`,
    }).trim();
    const tip = git(bare, "commit-tree", tree, "-p", "coordination-kit-work", "-m", "Edited");
    git(bare, "update-ref", "refs/heads/coordination-kit-work", tip);

    expect(await grace.json("sync")).toMatchObject({ code: 0, conflicts: [], invalid: [] });
    const history = await grace.json("history", ID);
    expect(JSON.stringify(history)).not.toContain(secret);
    expect(history.events).toMatchObject([
      { kind: "work.started", payload: { author: { email: ADA.email } } },
      { kind: "work.blocked", payload: { author: { email: ADA.email } } },
    ]);
    // The entries stay the same two, now published without the secret.
    expect(await grace.json("sync")).toMatchObject({ code: 0, conflicts: [], items: 1 });
    expect(published()).toHaveLength(2);
    expect(JSON.stringify(published())).not.toContain(secret);
  } finally {
    cleanup();
  }
});

it("refuses a journal entry whose author is not a name and email", () => {
  const journal = (author: unknown) =>
    new Map([
      [
        ID,
        {
          entries: [
            {
              at: "2026-11-01T00:00:00.000Z",
              author,
              crew: KIT,
              data: { owner: KIT },
              kind: "work.started",
            },
          ],
          id: ID,
          repository: KIT,
          schema: 1,
        },
      ],
    ]) as Journal;
  expect(() => validate(journal(ADA), KIT, "test")).not.toThrow();
  expect(() => validate(journal({ name: "" }), KIT, "test")).toThrow("work-journal-invalid");
});
