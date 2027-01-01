// Items that reach the default branch through a pull request, with a real Git history for each way to
// merge and a stand-in `gh` that answers from a list of pull requests.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";

import { describe, expect, it } from "vitest";

import type { SessionInput } from "../registry/testRegistry.ts";
import { Store } from "../store/db.ts";
import { messageWithBody } from "../store/messages/messages.ts";
import { runCli } from "../testCli.ts";
import { workStart } from "./live.ts";
import {
  commit,
  configureKit,
  git,
  IDS,
  itemOf,
  KIT,
  live,
  liveFixture,
  workFile,
} from "./testLive.ts";

const ID = "sk-0002";
const WORK = `${KIT}:${ID}`;
const FILE = `docs/work/${ID}.md`;
const URL = "https://github.com/owners/sample-kit.git";
const REPO = "--repo owners/sample-kit";

/** A pull request as GitHub gives it. */
interface Pull {
  readonly number: number;
  readonly state: "CLOSED" | "MERGED" | "OPEN";
  readonly isDraft: boolean;
  readonly reviewDecision: string | null;
  readonly isCrossRepository: boolean;
  readonly baseRefName: string;
  readonly headRefName: string;
  readonly headRefOid: string;
  readonly mergeCommit: { readonly oid: string } | null;
  readonly commits: { readonly nodes: readonly object[] };
}

/** The commits of RANGE as GitHub gives those of a pull request. */
const commitsOf = (at: string, range: string) => ({
  nodes: git(at, "rev-list", "--reverse", range)
    .split("\n")
    .map((oid) => {
      const [authoredDate, ...message] = git(at, "show", "-s", "--format=%aI%n%B", oid).split("\n");
      return { commit: { authoredDate, message: message.join("\n"), oid } };
    }),
});

const pull = (fields: Partial<Pull> = {}): Pull => ({
  baseRefName: "main",
  commits: { nodes: [] },
  headRefName: ID,
  headRefOid: "a".repeat(40),
  isCrossRepository: false,
  isDraft: false,
  mergeCommit: null,
  number: 42,
  reviewDecision: "REVIEW_REQUIRED",
  state: "OPEN",
  ...fields,
});

/** `gh` and `claude` that answer from the files next to them. */
const GH = `
const { calls, pulls } = JSON.parse(fs.readFileSync(state, "utf8"));
fs.writeFileSync(state, JSON.stringify({ calls: [...calls, args], pulls }));
if (pulls === null) process.exit(1);
const asked = args.at(-1);
const nodes = (keep) => ({ nodes: pulls.filter(keep).sort((a, b) => b.number - a.number) });
const sha = /commits\\/(\\w+)/u.exec(asked)?.[1];
if (sha !== undefined) {
  const run = { conclusion: "success", head_sha: sha, id: 1, name: "build", status: "completed" };
  console.log(JSON.stringify(
    asked.includes("check-runs") ? { check_runs: [run] } : { sha, statuses: [] }));
} else {
  const repository = {};
  const heads = /(\\w+): pullRequests\\(headRefName: "([^"]*)", baseRefName: "([^"]*)"/gu;
  for (const [, alias, head, base] of asked.matchAll(heads)) {
    repository[alias] = nodes((p) => p.headRefName === head && p.baseRefName === base);
  }
  console.log(JSON.stringify({ data: { repository } }));
}
`;
const CLAUDE = `
fs.writeFileSync(state + ".prompt", fs.readFileSync(0, "utf8"));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "",
  structured_output: { findings: [], verdict: "pass" } }));
`;

/** The kit with item sk-0001 on main, and a remote that Git takes for the one at URL. */
function setup(settings: object = {}, sessions: SessionInput[] = []) {
  const fixture = liveFixture(
    { kit: { "sk-0001": workFile("sk-0001", "On main", "approved") } },
    (all) => all.push(...sessions),
  );
  const { base, kit } = fixture;
  configureKit(fixture.root, { review: { harness: "claude" }, ...settings });
  const remote = join(base, "remote.git");
  git(base, "init", "-q", "--bare", "-b", "main", remote);
  git(kit, "remote", "add", "origin", URL);
  git(kit, "config", `url.${remote}.insteadOf`, URL);
  git(kit, "push", "-q", "origin", "main");
  git(kit, "remote", "set-head", "origin", "main");
  const state = join(base, "forge.json");
  const bin = join(base, "bin");
  mkdirSync(bin);
  for (const [name, script] of Object.entries({ claude: CLAUDE, gh: GH })) {
    const start = `const fs = require("node:fs");\nconst args = process.argv.slice(2);\n`;
    const text = `#!${process.execPath}\n${start}const state = ${JSON.stringify(state)};\n${script}`;
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  }
  /** What GitHub has; null when it cannot be reached. */
  const forge = (...pulls: (Pull | null)[]) =>
    writeFileSync(state, JSON.stringify({ calls: [], pulls: pulls[0] === null ? null : pulls }));
  forge();
  const env = {
    CLAUDE_CODE_SESSION_ID: IDS.kit,
    HOME: "/nonexistent/fixture",
    PATH: `${bin}${delimiter}${process.env.PATH}`,
  };
  const run = (...argv: string[]) => runCli(kit, env, ["--workspace", fixture.root, ...argv]);
  const json = async (...argv: string[]) => {
    const { code, err, json } = await run("--format=json", ...argv);
    expect(code, err).toBe(0);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return json as any;
  };
  const tree = join(kit, ".worktrees", ID);
  return {
    ...fixture,
    /** How often GitHub was asked since `forge`. */
    calls: () => JSON.parse(readFileSync(state, "utf8")).calls.length as number,
    close: () => run("work", "close", ID),
    create: (...flags: string[]) =>
      run(
        "work",
        "new",
        "--title",
        "It's new",
        "--scope",
        "Do it.",
        "--approved",
        "user",
        ...flags,
      ),
    env,
    forge,
    json,
    prompt: () => readFileSync(`${state}.prompt`, "utf8"),
    pull: () => git(kit, "pull", "-q", "--ff-only", "origin", "main"),
    push: () => git(tree, "push", "-q", "-u", "origin", ID),
    remote,
    run,
    /** Set the status of the item on its branch and push it. */
    set: (status: string) => {
      const text = readFileSync(join(tree, FILE), "utf8").replace(
        /^status: .*/mu,
        `status: ${status}`,
      );
      const sha = commit(tree, `Set ${status}`, { [FILE]: text });
      git(tree, "push", "-q", "-u", "origin", ID);
      return sha;
    },
    tree,
  };
}

/** The item with its work file committed on its branch, pushed, and taken. */
async function started(...flags: string[]) {
  const at = setup();
  expect((await at.create("--pr", ...flags)).code).toBe(0);
  commit(at.tree, "Add the item", {});
  at.push();
  expect((await at.run("work", "take", ID)).code).toBe(0);
  return at;
}

/** Merge the branch into the default branch of the remote as GitHub does, and return the pull request. */
function mergeBy(at: Awaited<ReturnType<typeof started>>, how: string, number = 42): Pull {
  const hub = join(at.base, `hub-${number}`);
  git(at.base, "clone", "-q", at.remote, hub);
  const head = git(hub, "rev-parse", `origin/${ID}`);
  const commits = commitsOf(hub, `origin/main..origin/${ID}`);
  if (how === "merge") {
    git(hub, "merge", "-q", "--no-ff", "-m", "Merged", `origin/${ID}`);
  } else if (how === "squash") {
    git(hub, "merge", "-q", "--squash", `origin/${ID}`);
    commit(hub, "Squashed", {});
  } else {
    // Always as new commits, as GitHub makes them.
    git(hub, "-c", "user.name=GitHub", "cherry-pick", `origin/main..origin/${ID}`);
  }
  git(hub, "push", "-q", "origin", "HEAD:main");
  return pull({
    commits,
    headRefOid: head,
    mergeCommit: { oid: git(hub, "rev-parse", "HEAD") },
    number,
    state: "MERGED",
  });
}

describe("work new --pr", () => {
  it("writes the work file in a new worktree on the item's branch, and commits nothing", async () => {
    const at = setup();
    const { out } = await at.create("--pr");
    expect(out).toContain(`to ${join(at.tree, FILE)}\n`);
    expect(out).toContain(`commit the file on branch ${ID}, then work take ${WORK}`);
    expect(readFileSync(join(at.tree, FILE), "utf8")).toContain("\npr: required\n");
    expect(git(at.tree, "rev-parse", "--abbrev-ref", "HEAD")).toBe(ID);
    expect(git(at.tree, "rev-parse", "HEAD")).toBe(git(at.kit, "rev-parse", "main"));
    expect(existsSync(join(at.kit, FILE))).toBe(false);
    // The branch alone says that the ID is taken, also for an item without a pull request.
    expect((await at.create("--pr")).out).toContain("sk-0003");
    expect((await at.create()).out).toContain("sk-0004");
    const again = ["--title", "X", "--scope", "X."];
    expect((await at.run("work", "new", ID, ...again)).err).toContain("(work-exists)");
    expect(existsSync(join(at.kit, FILE))).toBe(false);
  });

  it("refuses an ID whose work file the checkout has without a commit", async () => {
    const at = setup();
    writeFileSync(join(at.kit, FILE), "not committed\n");
    const { err } = await at.run("work", "new", ID, "--title", "T", "--scope", "S", "--pr");
    expect(err).toContain("(work-file-exists)");
    expect(git(at.kit, "branch", "--list", ID)).toBe("");
  });

  it("leaves an item without a pull request its branch that was made first", async () => {
    const at = setup();
    git(at.kit, "worktree", "add", "-q", "-b", ID, at.tree);
    const argv = ["--workspace", at.root, "work", "new", ID, "--title", "X", "--scope", "X."];
    const { code, err } = await runCli(at.tree, at.env, argv);
    expect(code, err).toBe(0);
    expect(existsSync(join(at.tree, FILE))).toBe(true);
  });

  it("is what a project can ask for of each item", async () => {
    const at = setup({ pr: { required: true } });
    expect((await at.create()).out).toContain(join(at.tree, FILE));
    expect(readFileSync(join(at.tree, FILE), "utf8")).toContain("\npr: required\n");
  });

  it("refuses without a GitHub remote and writes nothing", async () => {
    const at = setup();
    git(at.kit, "remote", "set-url", "origin", at.remote);
    expect((await at.create("--pr")).err).toContain("(project-forge-unconfigured)");
    git(at.kit, "checkout", "-q", "-b", "sk-0004");
    const file = workFile("sk-0004", "By hand", "approved", { pr: "required" });
    commit(at.kit, "By hand", { "docs/work/sk-0004.md": file });
    git(at.kit, "checkout", "-q", "main");
    expect((await at.run("work", "take", "sk-0004")).err).toContain("(project-forge-unconfigured)");
    expect((await at.json("work", "show", "sk-0004")).record).toBeNull();
    git(at.kit, "remote", "remove", "origin");
    expect((await at.create("--pr")).err).toContain("(project-forge-unconfigured)");
    expect(existsSync(at.tree)).toBe(false);
  });
});

describe("work new --pr that cannot write the work file", () => {
  /** The default branch has a file in the place of the folder docs, which the checkout lacks. */
  const blocked = () => {
    const at = setup();
    rmSync(join(at.kit, "docs"), { recursive: true });
    commit(at.kit, "No folder", { docs: "a file\n" });
    rmSync(join(at.kit, "docs"));
    return at;
  };

  it("removes the worktree and the branch that it made", async () => {
    const at = blocked();
    expect((await at.create("--pr")).err).toContain("project-work-file-unavailable");
    expect(existsSync(join(at.kit, ".worktrees/kit-0001"))).toBe(false);
    expect(git(at.kit, "branch", "--list", "kit-*")).toBe("");
  });

  it("names what is left when somebody changed it", async () => {
    const at = blocked();
    const hook = join(at.kit, ".git/hooks/post-checkout");
    mkdirSync(join(at.kit, ".git/hooks"), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\necho x > made-by-hook\n");
    chmodSync(hook, 0o755);
    const { err } = await at.create("--pr");
    expect(err).toContain("remove worktree .worktrees/kit-0001 and branch kit-0001, then retry");
    expect(existsSync(join(at.kit, ".worktrees/kit-0001/made-by-hook"))).toBe(true);
  });
});

describe("an item that needs a pull request", () => {
  it("prints how to open the draft first, then the plan and the work, and how to land it", async () => {
    const at = setup();
    await at.create("--pr", "--plan");
    commit(at.tree, "Add the item", {});
    const push = `git -C ${at.kit} push -u origin ${ID}`;
    const create =
      `gh pr create --draft ${REPO} --base main --head ${ID} ` +
      `--title '${ID}: It'\\''s new' --body 'Work file: ${FILE}'`;
    const first = await at.json("work", "take", ID);
    expect(first).toMatchObject({
      next: push,
      pr: { base: "main", open: [push, create], ready: `gh pr ready ${ID} ${REPO}` },
    });
    const text = (await at.run("work", "take", ID)).out;
    expect(text).toContain(
      `1. Run \`${push}\`.\n2. Run \`${create}\`.\n3. Run \`work take ${WORK}\``,
    );
    expect(text).not.toContain("approved plan");
    at.push();
    const second = (await at.run("work", "take", ID)).out;
    expect(second).toContain(`Unless the branch has a pull request, run \`${create}\``);
    expect(second).toContain(`of ${FILE}, after Scope. Commit only that file, on branch ${ID}.`);
    commit(at.tree, "Approve", {
      [FILE]: readFileSync(join(at.tree, FILE), "utf8")
        .replace("plan: required", "plan: approved (user, 2026-11-01)")
        .replace(/<!-- Describe the approach.*-->/u, "Do it."),
    });
    expect((await at.run("work", "take", ID)).out).toContain(
      `commit status: done in ${FILE} on branch ${ID}, push it, run gh pr ready ${ID} ${REPO}, wait ` +
        `until a person merged the pull request, pull branch main, then work close ${WORK}`,
    );
    expect(at.calls()).toBe(0);
  });

  it.each([false, true])(
    "tells a one-off session the same, with the branch pushed: %s",
    async (pushed) => {
      const conversation = "00000000-0000-4000-8000-0000000000b1";
      const at = setup({}, [{ address: `${KIT}/${ID}`, conversation }]);
      await at.create("--pr");
      commit(at.tree, "Add the item", {});
      if (pushed) {
        at.push();
      }
      const context = live(at, IDS.kit);
      const input = { harness: "claude" as const, pulled: null, reassign: true };
      const { id } = await workStart(context, itemOf(context, KIT, ID), input);
      const store = Store.forLayout(context, context.layout);
      const { body } = messageWithBody(store, id);
      store.close();
      expect(body).toMatch(
        pushed
          ? /2\. Unless the branch has a pull request, run `gh pr create [^]*3\. Run `.* work close /u
          : /2\. Run `git .* push -u origin sk-0002`\.\n3\. Run `gh pr create .*\n4\. Run `.* work take /u,
      );
      expect(body).toContain("Before that command, commit status: done in");
    },
  );

  it("asks for the first commit when its work file is on the default branch", async () => {
    const at = setup({ pr: { required: true } });
    expect((await at.json("work", "take", "sk-0001")).next).toContain("worktree add -b sk-0001");
    git(at.kit, "worktree", "add", "-q", "-b", "sk-0001", join(at.kit, ".worktrees/sk-0001"));
    expect((await at.run("work", "take", "sk-0001")).out).toContain(
      `commit the first change on branch sk-0001, then work take ${KIT}:sk-0001`,
    );
  });

  it("gives the reviewer what changed in the work file since the commit that added it", async () => {
    const at = await started("--review");
    commit(at.tree, "Change", {
      [FILE]: readFileSync(join(at.tree, FILE), "utf8").replace("Do it.", "Do less."),
      "change.txt": "new\n",
    });
    const { code, err, out } = await at.run("work", "review", ID);
    expect(code, err).toBe(0);
    expect(out).toContain(`on branch ${ID}, push it, run gh pr ready ${ID}`);
    expect(at.prompt()).toContain("-Do it.\n+Do less.\n");
    expect(at.prompt()).toContain("is a blocking finding");
  });

  it.each(["merge", "squash", "rebase"])(
    "closes once a %s brought it to the default branch, with its review",
    async (how) => {
      const at = await started("--review");
      const change = commit(at.tree, "Change", { "change.txt": "new\n" });
      expect((await at.run("work", "review", ID)).code).toBe(0);
      const done = at.set("done");
      const merged = mergeBy(at, how);
      at.forge(merged);
      expect((await at.close()).err).toContain(
        "pull request #42 is merged, and branch main here lacks it; pull main, then retry (work-not-done)",
      );
      at.pull();
      const closed = await at.json("work", "close", ID);
      expect(closed.record).toMatchObject({ finishedStatus: "done" });
      expect(closed.next).toContain(`branch -D ${ID}`);
      expect([change, done]).not.toContain(closed.record.commit);
      // A closed item asks GitHub nothing.
      at.forge(null);
      expect((await at.json("work", "show", ID)).pr).toBeNull();
    },
  );

  it("does not close before the merge, and says what its pull request waits for", async () => {
    const at = await started();
    at.set("done");
    const reason = async (...pulls: (Pull | null)[]) => {
      at.forge(...pulls);
      return (await at.close()).err;
    };
    expect(await reason()).toContain(`branch ${ID} has no pull request into main`);
    expect(await reason(pull({ isDraft: true }))).toContain(
      `#42 is a draft; push status: done on branch ${ID}, run gh pr ready ${ID} ${REPO}, and wait`,
    );
    expect(await reason(pull())).toContain("#42 is not merged yet");
    expect(await reason(pull({ state: "CLOSED" }))).toContain("#42 was closed without a merge");
    expect(await reason(null)).toContain("forge-request-failed");
    expect((await at.json("work", "show", ID)).record.state).toBe("started");
  });

  it("does not close after a push of its work file to the default branch", async () => {
    const at = await started();
    const done = at.set("done");
    const commits = commitsOf(at.kit, `origin/main..${ID}`);
    git(at.kit, "merge", "-q", "--ff-only", ID);
    at.forge(pull({ commits }));
    expect((await at.close()).err).toContain("(work-not-pushed)");
    git(at.kit, "push", "-q", "origin", "main");
    expect((await at.close()).err).toContain("(pull-request-required)");
    // GitHub takes the pull request for merged when a direct push brought its last commit.
    const merged = { commits, mergeCommit: { oid: done }, state: "MERGED" } as const;
    at.forge(pull({ ...merged, headRefOid: done }));
    expect((await at.close()).err).toContain("(pull-request-required)");
    at.forge(null);
    expect((await at.close()).err).toContain("forge-request-failed");
  });

  it("closes as cancelled from its branch, and names no command that deletes its commits", async () => {
    const at = await started();
    at.set("cancelled");
    at.forge(null);
    // The remote can have lost the branch that the last fetch saw.
    const closed = await at.json("work", "close", ID);
    expect(closed).toMatchObject({ next: null, record: { finishedStatus: "cancelled" } });
    expect(at.calls()).toBe(0);
  });

  it("closes after a rebase with a commit after the one that set it to done", async () => {
    const at = await started();
    at.set("done");
    commit(at.tree, "Fix\n\nIt was wrong.", { "change.txt": "right\n" });
    at.push();
    at.forge(mergeBy(at, "rebase"));
    at.pull();
    expect((await at.json("work", "close", ID)).record).toMatchObject({ finishedStatus: "done" });
  });

  it("does not count the merge of another branch or of a fork", async () => {
    const at = await started();
    at.set("done");
    const merged = mergeBy(at, "squash");
    at.pull();
    at.forge({ ...merged, headRefName: "topic" }, { ...merged, isCrossRepository: true });
    expect((await at.close()).err).toContain("(pull-request-required)");
  });

  it.each(["merge", "squash", "rebase"])(
    "does not close when a direct push brought its work file just before a %s",
    async (how) => {
      const at = await started();
      const done = at.set("done");
      git(at.kit, "merge", "-q", "--ff-only", ID);
      commit(at.tree, "Fix", { "change.txt": "right\n" });
      commit(at.tree, "Fix more", { "change.txt": "all right\n" });
      at.push();
      // The list of GitHub can still have the commits that the push brought.
      const commits = commitsOf(at.tree, `origin/main..${ID}`);
      git(at.kit, "push", "-q", "origin", "main");
      const merged = { ...mergeBy(at, how), commits };
      at.pull();
      at.forge(merged);
      expect((await at.close()).err).toContain(`has commit ${done.slice(0, 12)}, which no merged`);
    },
  );

  it("does not close when a direct push brought the merge of main into its branch", async () => {
    const at = await started();
    git(at.kit, "merge", "-q", "--ff-only", ID);
    const text = readFileSync(join(at.kit, FILE), "utf8").replace(/^status: .*/mu, "status: done");
    commit(at.kit, "Set done", { [FILE]: text });
    commit(at.tree, "Change", { "change.txt": "new\n" });
    git(at.tree, "merge", "-q", "--no-edit", "main");
    const tip = git(at.tree, "rev-parse", "HEAD");
    at.push();
    git(at.kit, "merge", "-q", "--ff-only", ID);
    git(at.kit, "push", "-q", "origin", "main");
    at.forge(pull({ headRefOid: tip, mergeCommit: { oid: tip }, state: "MERGED" }));
    expect((await at.close()).err).toContain("(pull-request-required)");
  });

  it("does not close when copies of its commits were pushed just before a squash", async () => {
    const at = await started();
    at.set("done");
    git(at.kit, "commit", "-q", "--allow-empty", "-m", "Another change");
    git(at.kit, "cherry-pick", "--allow-empty", `origin/main..${ID}`);
    git(at.kit, "push", "-q", "origin", "main");
    commit(at.tree, "Fix", { "change.txt": "right\n" });
    at.push();
    const merged = mergeBy(at, "squash");
    at.pull();
    at.forge(merged);
    expect((await at.close()).err).toContain("(pull-request-required)");
  });

  it.each(["merge", "squash", "rebase"])(
    "closes with a fix that its second pull request brought by a %s, and not by a direct push",
    async (how) => {
      const at = await started("--review");
      commit(at.tree, "Change", { "change.txt": "wrong\n" });
      at.set("done");
      const first = mergeBy(at, how);
      at.pull();
      git(at.tree, "reset", "-q", "--hard", "main");
      const fix = commit(at.tree, "Fix", { "change.txt": "right\n" });
      expect((await at.run("work", "review", ID)).code).toBe(0);
      git(at.tree, "push", "-q", "--force", "origin", ID);
      const second = mergeBy(at, how, 43);
      at.pull();
      at.forge(first);
      expect((await at.close()).err).toContain("(pull-request-required)");
      at.forge(first, second);
      const closed = await at.json("work", "close", ID);
      expect(closed.record.commit).not.toBe(fix);
      expect(closed.next).toContain(`branch -D ${ID}`);
    },
  );

  it("gets its worktree before its plan in a clone that has the branch of the remote only", async () => {
    const at = setup();
    await at.create("--pr", "--plan");
    commit(at.tree, "Add the item", {});
    at.push();
    git(at.kit, "worktree", "remove", at.tree);
    git(at.kit, "branch", "-q", "-D", ID);
    const add = `git -C ${at.kit} worktree add .worktrees/${ID} ${ID}`;
    expect((await at.json("work", "take", ID)).next).toBe(add);
    expect((await at.run("work", "take", ID)).out).toContain(
      `1. Run \`${add}\`.\n2. Write the approach`,
    );
    git(at.kit, "worktree", "add", "-q", `.worktrees/${ID}`, ID);
    expect((await at.json("work", "take", ID)).next).toContain("question open");
  });

  it("is updated before it is reviewed or taken when its remote branch is ahead", async () => {
    const at = await started();
    commit(at.tree, "Change", { "change.txt": "new\n" });
    const old = git(at.tree, "rev-parse", "HEAD");
    commit(at.tree, "Scope", {
      [FILE]: readFileSync(join(at.tree, FILE), "utf8").replace("Do it.", "More."),
    });
    at.push();
    git(at.tree, "reset", "-q", "--hard", old);
    expect((await at.run("work", "review", ID)).err).toContain("(review-branch-behind)");
    const merge = `git -C ${at.tree} merge --ff-only origin/${ID}`;
    expect((await at.json("work", "take", ID)).next).toBe(merge);
    // Without its worktree, both.
    git(at.kit, "worktree", "remove", at.tree);
    const both = `git -C ${at.kit} worktree add .worktrees/${ID} ${ID} && ${merge}`;
    expect((await at.json("work", "take", ID)).next).toBe(both);
    git(at.kit, "worktree", "add", "-q", at.tree, ID);
    commit(at.tree, "Diverged", { "change.txt": "other\n" });
    expect((await at.run("work", "review", ID)).code).toBe(0);
  });

  it("is open for completion until the merge", async () => {
    const at = await started();
    at.set("done");
    const { out } = await at.run("completion", "suggest", "--", "work", "take", "sk-");
    expect(out).toContain(ID);
  });
});

describe("an item that the default branch had before its project required pull requests", () => {
  const ON = "sk-0001";
  const PATH = `docs/work/${ON}.md`;
  const text = (status: string, options: object = {}) => workFile(ON, "On main", status, options);
  const PLANNED = { plan: "approved (user, 2026-11-01)", planText: "Do it." };
  /** The project, and the item's worktree on a new branch. */
  const existing = () => {
    const at = setup({ plan: { required: true }, pr: { required: true } });
    const tree = join(at.kit, ".worktrees", ON);
    const branch = () => git(at.kit, "worktree", "add", "-q", "-b", ON, tree, "main");
    return { ...at, branch, tree };
  };

  it("is planned on its branch, whose work file counts until the merge", async () => {
    const at = existing();
    const add = `git -C ${at.kit} worktree add -b ${ON} .worktrees/${ON} main`;
    const { out } = await at.run("work", "take", ON);
    expect(out).toContain(`1. Run \`${add}\`.\n2. Write the approach`);
    expect(out).toContain(`on branch ${ON}`);
    expect(out).not.toContain("on branch main");
    at.branch();
    commit(at.tree, "Plan", { [PATH]: text("approved", PLANNED) });
    const counted = { plan: "approved", workFile: { branch: ON, status: "approved" } };
    expect(await at.json("work", "show", ON)).toMatchObject(counted);
    expect((await at.json("work", "list")).items).toMatchObject([{ id: ON, plan: "approved" }]);
    commit(at.kit, "Merged", { [PATH]: text("done", PLANNED) });
    expect((await at.json("work", "show", ON)).workFile).toMatchObject({
      branch: "main",
      status: "done",
    });
    expect((await at.json("work", "list")).items).toEqual([]);
  });

  it.each(["done", "cancelled"])(
    "is open until the merge with %s on its branch",
    async (status) => {
      const at = existing();
      at.branch();
      commit(at.tree, status, { [PATH]: text(status, PLANNED) });
      expect((await at.json("work", "show", ON)).workFile).toMatchObject({ status: "approved" });
      expect((await at.json("work", "list")).items).toMatchObject([{ milestone: "approved" }]);
    },
  );

  it("keeps the work file of the default branch when its branch did not change it", async () => {
    const at = existing();
    at.branch();
    commit(at.tree, "Change", { "change.txt": "new\n" });
    commit(at.kit, "Plan", { [PATH]: text("approved", PLANNED) });
    expect(await at.json("work", "show", ON)).toMatchObject({
      plan: "approved",
      workFile: { branch: "main" },
    });
  });

  it("supersedes what its file on the default branch says, until the merge changes it", async () => {
    const at = existing();
    commit(at.kit, "Supersede", {
      "docs/work/sk-0004.md": workFile("sk-0004", "Old", "approved"),
      [PATH]: text("approved", { supersedes: "sk-0004" }),
    });
    at.branch();
    commit(at.tree, "Plan", { [PATH]: text("approved", PLANNED) });
    expect((await at.json("work", "list")).items).toMatchObject([{ id: ON }]);
  });
});

describe("the pull requests in status", () => {
  const shown = async (at: Awaited<ReturnType<typeof started>>, ...pulls: (Pull | null)[]) => {
    at.forge(...pulls);
    const { items } = (await at.json("status", KIT)).work[0];
    return items.find(({ id }: { id: string }) => id === ID).pr;
  };

  it("come from one request, and from none without an item that needs one", async () => {
    const at = await started();
    await at.create("--pr");
    commit(join(at.kit, ".worktrees/sk-0003"), "Add another", {});
    expect(await shown(at, pull({ isDraft: true }))).toEqual({ number: 42, state: "draft" });
    expect(at.calls()).toBe(1);
    const { out } = await at.run("status", KIT);
    expect(out).toContain(`Item ${WORK} (in-progress, PR #42 is a draft, `);
    expect(out).toContain("(approved, needs a PR)");
    at.forge();
    expect((await at.run("work", "list")).out).toContain("needs a PR");
    expect(at.calls()).toBe(0);
    const without = setup();
    await without.json("status");
    expect(without.calls()).toBe(0);
  });

  it("show the open one, else the merged one, else the newest, into the default branch only", async () => {
    const at = await started();
    const closed = pull({ number: 9, state: "CLOSED" });
    const merged = pull({ number: 5, state: "MERGED" });
    const other = [
      pull({ baseRefName: "release", number: 50 }),
      pull({ isCrossRepository: true, number: 51 }),
    ];
    const open = pull({ number: 3, reviewDecision: "CHANGES_REQUESTED" });
    expect(await shown(at, closed, merged, open, ...other)).toEqual({
      number: 3,
      state: "changes-requested",
    });
    expect(await shown(at, closed, merged, ...other)).toEqual({ number: 5, state: "merged" });
    expect(await shown(at, closed, pull({ number: 8, state: "CLOSED" }))).toEqual({
      number: 9,
      state: "closed",
    });
    expect(await shown(at, pull({ reviewDecision: "APPROVED" }))).toMatchObject({
      state: "approved",
    });
    expect(await shown(at, pull({ reviewDecision: null }))).toMatchObject({
      state: "waits-for-review",
    });
    expect(await shown(at, ...other)).toEqual({ number: null, state: "none" });
  });

  it("are unknown, with a warning and the rest complete, when GitHub cannot be read", async () => {
    const at = await started();
    expect(await shown(at, null)).toEqual({ number: null, state: "unknown" });
    const { code, out } = await at.run("status", KIT);
    expect(code).toBe(0);
    expect(out).toContain("PR unknown");
    expect(out).toContain("forge-request-failed");
    // A PATH with Git alone, because the machine can have a real gh.
    const alone = join(at.base, "git-alone");
    mkdirSync(alone);
    const found = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    symlinkSync(found, join(alone, "git"));
    at.env.PATH = alone;
    expect((await at.json("status", KIT)).warnings).toContainEqual(
      expect.objectContaining({ code: "forge-cli-unavailable", subject: KIT }),
    );
  });
});
