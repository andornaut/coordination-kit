import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../cli.ts";
import { EXIT_OK } from "../core/cli/io.ts";
import type { GitRunner } from "../core/git.ts";
import { itemWorkFiles, readWorkFile } from "./itemFiles.ts";
import { workClose } from "./live.ts";
import {
  commit,
  configureKit,
  git,
  IDS,
  itemOf,
  KIT,
  live,
  liveFixture,
  liveIo,
  workFile,
} from "./testLive.ts";

const ID = "sk-0005";
const path = (id: string) => `docs/work/${id}.md`;
const file = (title: string, status = "approved", options: object = { pr: "required" }) => ({
  [path(ID)]: workFile(ID, title, status, options),
});

/** The kit with item sk-0001 on main and a bare remote, whose default branch is main. */
function setup() {
  const fixture = liveFixture({ kit: { "sk-0001": workFile("sk-0001", "On main", "approved") } });
  const { base, kit } = fixture;
  const remote = join(base, "remote.git");
  git(base, "init", "-q", "--bare", "-b", "main", remote);
  const url = "https://github.com/owners/sample-kit.git";
  git(kit, "remote", "add", "origin", url);
  git(kit, "config", `url.${remote}.insteadOf`, url);
  git(kit, "push", "-q", "origin", "main");
  git(kit, "remote", "set-head", "origin", "main");
  /** Commit FILES on the branch NAME, new from main, and go back to main. */
  const branch = (name: string, files: Record<string, string>) => {
    const exists = git(kit, "branch", "--list", name) !== "";
    git(kit, "checkout", "-q", ...(exists ? [name] : ["-b", name, "main"]));
    const sha = commit(kit, `On ${name}`, files);
    git(kit, "checkout", "-q", "main");
    return sha;
  };
  /** Publish the branch of the item, and go on without the local one. */
  const onlyRemote = () => {
    git(kit, "push", "-q", "origin", ID);
    git(kit, "branch", "-q", "-D", ID);
  };
  const context = () => live(fixture, IDS.kit);
  /** The title and branch of the item as one read and as the read of all give them; they agree. */
  const found = () => {
    const at = itemOf(context(), KIT, ID);
    const one = readWorkFile(context().git, at.project, ID);
    const all = itemWorkFiles(context().git, at.project).files.get(ID);
    expect(all && [all.branch, all.text]).toEqual(
      one === null ? undefined : [one.branch, one.text],
    );
    return one && [one.title, one.branch];
  };
  const run = async (format: string, ...argv: string[]) => {
    const io = liveIo(fixture, kit, IDS.kit);
    const code = await main(io, [`--format=${format}`, ...argv]);
    return { code, ...io.output() };
  };
  const json = async (...argv: string[]) => {
    const { code, err, out } = await run("json", ...argv);
    expect(code, err).toBe(EXIT_OK);
    return JSON.parse(out);
  };
  return { ...fixture, branch, context, found, json, onlyRemote, remote, run };
}

describe("the work file of an item that reaches the default branch through a pull request", () => {
  it("is read from the item's own branch until the default branch has it", () => {
    const at = setup();
    at.branch(ID, file("Mine"));
    expect(at.found()).toEqual(["Mine", ID]);
    at.onlyRemote();
    expect(at.found()).toEqual(["Mine", ID]);
    commit(at.kit, "Merged", file("Merged", "done"));
    expect(at.found()).toEqual(["Merged", "main"]);
  });

  it("is not read from a branch that asks for no pull request, unless the project does", () => {
    const at = setup();
    at.branch(ID, file("Plain", "approved", {}));
    expect(at.found()).toBeNull();
    configureKit(at.root, { pr: { required: true } });
    expect(at.found()).toEqual(["Plain", ID]);
    // Only the branch named after the item counts.
    at.branch("sk-0006", { [path("sk-0007")]: workFile("sk-0007", "Other", "approved") });
    at.branch("topic", { [path("sk-0008")]: workFile("sk-0008", "Other", "approved") });
    const { project } = itemOf(at.context(), KIT, ID);
    expect([...itemWorkFiles(at.context().git, project).files.keys()]).toEqual(["sk-0001", ID]);
  });

  it("is read from the branch that contains the other, and the local one when they diverged", () => {
    const at = setup();
    const first = at.branch(ID, file("First"));
    git(at.kit, "push", "-q", "origin", ID);
    at.branch(ID, file("Local ahead"));
    expect(at.found()).toEqual(["Local ahead", ID]);
    git(at.kit, "push", "-q", "origin", ID);
    git(at.kit, "branch", "-q", "-f", ID, first);
    expect(at.found()).toEqual(["Local ahead", ID]);
    at.branch(ID, file("Diverged"));
    expect(at.found()).toEqual(["Diverged", ID]);
  });

  it("is not read from what finished work left", () => {
    const at = setup();
    at.branch(ID, file("Merged"));
    git(at.kit, "merge", "-q", "--ff-only", ID);
    commit(at.kit, "Delete it", { [path(ID)]: null });
    expect(at.found()).toBeNull();
    at.branch(ID, file("Squashed"));
    expect(at.found()).toEqual(["Squashed", ID]);
    commit(at.kit, "Summarize", {
      "docs/summaries/README.md": `---\ncovers: ${ID}\n---\n\n# Summaries\n`,
    });
    expect(at.found()).toBeNull();
  });

  it("hides no other item when it is not valid or Git cannot read its branch, and warns", async () => {
    const at = setup();
    at.branch(ID, file("Good"));
    at.branch("sk-0006", { [path("sk-0006")]: "---\npr: required\nid: sk-0009\n---\n" });
    for (const id of ["sk-0007", "sk-0008", "xx-0001"]) {
      at.branch(id, { [path(id)]: workFile(id, "Lost", "approved") });
    }
    // A commit whose tree is missing, and a missing commit.
    const text = join(at.base, "commit.txt");
    const commitOf = git(at.kit, "cat-file", "commit", "sk-0007");
    writeFileSync(text, `${commitOf.replace(/^tree .*/u, `tree ${"1".repeat(40)}`)}\n`);
    const sha = git(at.kit, "hash-object", "-t", "commit", "-w", "--literally", text);
    writeFileSync(join(at.kit, ".git/refs/heads/sk-0007"), `${sha}\n`);
    writeFileSync(join(at.kit, ".git/refs/heads/sk-0008"), `${"2".repeat(40)}\n`);
    // Another prefix than the project's is not its item.
    writeFileSync(join(at.kit, ".git/refs/heads/xx-0001"), `${"3".repeat(40)}\n`);
    const warning = (id: string, cause: string) => ({
      code: "work-file-invalid",
      message: `${path(id)} on refs/heads/${id}: ${cause}`,
      subject: `${KIT}:${id}`,
    });
    const warnings = [
      warning("sk-0007", "Git cannot read the branch"),
      warning("sk-0008", "Git cannot read the branch"),
      warning("sk-0006", "id is sk-0009, not sk-0006"),
    ];
    const items = [{ id: "sk-0001" }, { id: ID }];
    expect(await at.json("work", "list")).toMatchObject({ complete: true, items, warnings });
    expect((await at.run("text", "work", "list")).out).toContain(
      `\nwarning: ${KIT}:sk-0006: ${warnings[2]!.message} (work-file-invalid)\n`,
    );
    const status = JSON.parse((await at.run("json", "status", KIT)).out);
    expect(status.warnings).toEqual(expect.arrayContaining(warnings));
    const shown = async (id: string) => (await at.run("json", "work", "show", id)).err;
    expect(await shown("sk-0006")).toContain("id is sk-0009, not sk-0006");
    expect(await shown("sk-0007")).toContain("Git cannot read the branch");
  });

  it.each([
    ["an empty", ""],
    ["a binary", "a\0b\n"],
  ])("warns about %s work file on a branch, and refuses the item", async (_kind, text) => {
    const at = setup();
    configureKit(at.root, { pr: { required: true } });
    // One that the default branch has too, and one that it does not.
    at.branch("sk-0001", { [path("sk-0001")]: text });
    at.branch(ID, { [path(ID)]: text });
    const { items, warnings } = await at.json("work", "list");
    expect(items).toMatchObject([{ id: "sk-0001", title: "On main" }]);
    expect(warnings).toMatchObject([{ subject: `${KIT}:sk-0001` }, { subject: `${KIT}:${ID}` }]);
    expect((await at.run("json", "work", "show", ID)).err).toContain("work-file-invalid");
    expect((await at.run("json", "work", "show", "sk-0001")).err).toContain("work-file-invalid");
  });

  it("starts no Git process for each branch", () => {
    const at = setup();
    const calls = () => {
      let count = 0;
      const context = at.context();
      const counting: GitRunner = (cwd, args) => {
        count += 1;
        return context.git(cwd, args);
      };
      const { project } = itemOf(context, KIT, ID);
      return [itemWorkFiles(counting, project).files.size, count];
    };
    at.branch(ID, file("One"));
    const [one, before] = calls();
    for (const id of ["sk-0011", "sk-0012", "sk-0013", "sk-0014"]) {
      at.branch(id, { [path(id)]: workFile(id, "More", "approved", { pr: "required" }) });
      git(at.kit, "push", "-q", "origin", id);
    }
    expect([one, calls()]).toEqual([2, [6, before]]);
  });
});

describe("an item whose work file is only on its own branch", () => {
  it("is shown, taken, blocked and counted like any other, and is open until the merge", async () => {
    const at = setup();
    at.branch(ID, file("Mine", "approved", { plan: "required", pr: "required" }));
    git(at.kit, "push", "-q", "origin", ID);
    const taken = await at.json("work", "take", ID);
    const workFileOf = { branch: ID, path: path(ID), status: "approved" };
    expect(taken).toMatchObject({ plan: "missing", workFile: workFileOf });
    expect((await at.run("text", "work", "take", ID)).out).toContain(
      `Commit only that file, on branch ${ID}.`,
    );
    at.branch(ID, file("Mine", "done", { pr: "required", supersedes: "sk-0001" }));
    await at.json("work", "block", ID, "--reason", "Waits");
    expect((await at.json("work", "unblock", ID)).next).toBe(`work close ${KIT}:${ID}`);
    // Neither its done nor what it supersedes counts before the merge.
    const open = [
      { id: "sk-0001", milestone: "approved" },
      { id: ID, milestone: "in-progress", title: "Mine" },
    ];
    expect((await at.json("work", "list")).items).toMatchObject(open);
    const { work } = JSON.parse((await at.run("json", "status", KIT)).out);
    expect(work[0].items).toMatchObject(open);
    expect(await at.json("work", "show", ID)).toMatchObject({ workFile: workFileOf });
    expect((await at.run("text", "work", "show", ID)).out).toContain(
      `\nWork file: ${path(ID)} on branch ${ID}, approved\n`,
    );
    const created = await at.json("work", "new", "--title", "Next", "--scope", "Next.");
    expect(created.id).toBe("sk-0006");
    const again = await at.run("json", "work", "new", ID, "--title", "X", "--scope", "X.");
    expect(again.err).toContain(`the item has a work file on branch ${ID}`);
    commit(at.kit, "Merged", file("Mine", "done", { pr: "required", supersedes: "sk-0001" }));
    expect((await at.json("work", "list")).items).toMatchObject([{ id: "sk-0006" }]);
  });

  it("gets a local branch that follows the remote one when it is taken in another clone", async () => {
    const at = setup();
    const sha = at.branch(ID, file("Theirs"));
    at.onlyRemote();
    const { next } = await at.json("work", "take", ID);
    expect(next).toContain(` worktree add .worktrees/${ID} ${ID}`);
    git(at.kit, "worktree", "add", "-q", `.worktrees/${ID}`, ID);
    expect(git(at.kit, "rev-parse", ID)).toBe(sha);
    expect(git(at.kit, "rev-parse", "--abbrev-ref", `${ID}@{upstream}`)).toBe(`origin/${ID}`);
  });

  it("closes as cancelled from its branch", async () => {
    const at = setup();
    at.branch(ID, file("Given up", "cancelled"));
    const context = at.context();
    const closed = await workClose(context, itemOf(context, KIT, ID), async () => undefined);
    expect(closed.record).toMatchObject({ finishedStatus: "cancelled" });
  });

  it("is shared by work sync", async () => {
    const at = setup();
    configureKit(at.root, { workSync: true });
    git(at.kit, "config", "user.name", "Ada");
    git(at.kit, "config", "user.email", "ada@example.test");
    at.branch(ID, file("Mine"));
    at.branch("sk-0006", { [path("sk-0006")]: workFile("sk-0006", "Plain", "approved") });
    expect((await at.json("work", "take", ID)).sync).toMatchObject({ status: "synced" });
    expect(git(at.remote, "ls-tree", "-r", "--name-only", "coordination-kit-work")).toContain(
      `${ID}.json`,
    );
  });
});
