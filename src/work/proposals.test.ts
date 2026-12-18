import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { main } from "../cli.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { TEST_CONTEXT } from "../core/testFixtures.ts";
import { Store } from "../store/db.ts";
import { propose, recordProposal } from "../store/projects/testProposals.ts";

const OWNER = { nativeId: "00000000-0000-4000-8000-000000000002", role: "sample/reviewer" };
const SHA = "b".repeat(40);

it("keeps proposals as read-only history until a work file replaces them", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "ck-proposals-"));
  try {
    const repo = join(scratch, "sample");
    mkdirSync(repo);
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], {
        cwd: repo,
        encoding: "utf8",
      }).trim();
    const run = async (...args: string[]) => {
      let out = "";
      let err = "";
      const code = await main(
        {
          cwd: repo,
          env: { PATH: process.env.PATH },
          err: (text) => {
            err += text;
          },
          out: (text) => {
            out += text;
          },
        },
        args,
      );
      return { code, err, json: out === "" ? null : (JSON.parse(out) as Record<string, unknown>) };
    };
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, ".gitignore"), "/.*-kit/\n.worktrees/\n");
    expect(
      await run("init", "--app", "sample", "--role", "maintainer", "--role", "reviewer"),
    ).toMatchObject({ code: 0 });
    git("add", "coordination-kit.json", ".gitignore");
    git("commit", "-qm", "init");
    const store = Store.forLayout(TEST_CONTEXT, loadLayout(repo));
    try {
      const owner = OWNER.role;
      for (const id of ["sample-0001", "sample-0002", "sample-0003"]) {
        propose(store, OWNER, { id, title: "Review" });
        recordProposal(store, OWNER, "started", { id, owner });
      }
      const candidate = {
        baseSha: "a".repeat(40),
        branch: "sample-0002",
        evidence: "ci:run-1",
        headSha: SHA,
        policySha: "e".repeat(64),
        review: "off",
        summary: "Candidate",
      };
      recordProposal(store, OWNER, "ready", { id: "sample-0002", owner }, { candidate }, `:${SHA}`);
      recordProposal(
        store,
        OWNER,
        "closed",
        { id: "sample-0003", owner },
        { reason: "Dropped", state: "cancelled" },
      );
    } finally {
      store.close();
    }

    expect(await run("work", "show", "sample-0001")).toMatchObject({
      code: 0,
      json: { kind: "proposed", proposal: { state: "in-progress", title: "Review" } },
    });
    expect((await run("work", "list")).json).toMatchObject({
      items: [
        { id: "sample-0001", kind: "proposed", milestone: "in-progress", owner: OWNER.role },
        { id: "sample-0002", kind: "proposed", milestone: "ready" },
      ],
    });
    expect((await run("work", "list", "--state", "closed")).json).toMatchObject({
      items: [{ id: "sample-0003", kind: "proposed", milestone: "cancelled" }],
    });
    const retired = {
      code: 3,
      err:
        '{"error":"work-proposal-retired","reason":"proposals are read only: cancel it with ' +
        'Coordination Kit 20.5.0, or rewrite it as a work file with work new and commit it"}\n',
    };
    for (const args of [
      ["start", "sample-0001"],
      ["commit", "sample-0001", SHA],
      ["ready", "sample-0002", "--summary", "Done", "--evidence", "ci:run-1"],
      ["ai-review", "sample-0002"],
      ["verify", "sample-0002"],
      ["cancel", "sample-0001"],
      ["file", "sample-0001"],
      ["history", "sample-0003"],
      ["block", "sample-0001", "--reason", "Waiting"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run("work", ...args), args.join(" ")).toMatchObject(retired);
    }

    // A proposal with a candidate stays history; one without is rewritten as a work file.
    const scope = ["--title", "Review", "--scope", "Check.", "--owner", "sample/reviewer"];
    expect(await run("work", "new", "sample-0002", ...scope)).toMatchObject({
      code: 3,
      err:
        '{"error":"work-exists","reason":"the store records a proposal with a candidate: ' +
        'finish it with Coordination Kit 20.5.0"}\n',
    });
    const approved = ["--approved", "user, 2026-12-18"];
    expect(await run("work", "new", "sample-0001", ...scope, ...approved)).toMatchObject({
      code: 0,
    });
    git("add", "docs");
    git("commit", "-qm", "Rewrite sample-0001 as a work file");
    expect(await run("work", "show", "sample-0001")).toMatchObject({
      json: {
        kind: "file",
        owner: OWNER.role,
        proposal: { state: "in-progress" },
        record: null,
        workFile: { path: "docs/work/sample-0001.md", status: "approved" },
      },
    });
    expect(await run("work", "start", "sample-0001")).toMatchObject({ code: 0, err: "" });

    // The proposal records replay unchanged.
    const before = (await run("work", "show", "sample-0002")).json;
    const replay = Store.forLayout(TEST_CONTEXT, loadLayout(repo));
    try {
      replay.rebuild();
    } finally {
      replay.close();
    }
    expect((await run("work", "show", "sample-0002")).json).toEqual(before);
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
});
