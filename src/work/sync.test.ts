import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ReasonedStoreError } from "../store/types.ts";
import { type Entry, type Item, type Journal, validate, validItems } from "./journal.ts";
import { combine, gitFailure, reconcile, transport } from "./sync.ts";

const PROJECT = "sample-kit";
const OWNER = PROJECT;

function entry(kind: string, data: Entry["data"] = {}, minute = 0): Entry {
  return { at: new Date(Date.UTC(2026, 10, 1, 0, minute)).toISOString(), data, kind, crew: OWNER };
}

const started = entry("work.started", { owner: OWNER });
const blocked = entry("work.blocked", {}, 1);
const unblocked = entry("work.unblocked", {}, 2);
const ready = entry("work.ready", {}, 3);
const finished = entry("work.finished", { owner: OWNER, sha: "a".repeat(40) }, 4);

function item(id: string, ...entries: Entry[]): Item {
  return { entries, id, repository: PROJECT, schema: 1 };
}

function journal(...items: Item[]): Journal {
  return new Map(items.map((value) => [value.id, value]));
}

function reason(action: () => unknown): string | null {
  try {
    action();
    return null;
  } catch (error) {
    return error instanceof ReasonedStoreError ? `${error.code}: ${error.reason}` : String(error);
  }
}

describe("journal reconcile", () => {
  const restarted = entry("work.started", { owner: OWNER }, 5);

  it("combines two sides when only one added entries since the base", () => {
    const short = item("sk-0001", started);
    const long = item("sk-0001", started, blocked, unblocked);
    expect(combine(undefined, short, long)).toEqual(long);
    expect(combine(undefined, long, short)).toEqual(long);
    expect(combine(short, long, short)).toEqual(long);
    // Both sides added entries after the shared start.
    expect(combine(short, item("sk-0001", started, ready), long)).toBeUndefined();
    // The remote dropped an entry this clone saw published.
    expect(combine(long, long, short)).toBeUndefined();
    // Two starts differ until this clone has seen the published one.
    expect(combine(undefined, short, item("sk-0001", restarted))).toBeUndefined();
    const published = item("sk-0001", restarted, ready);
    expect(combine(item("sk-0001", restarted), short, published)).toEqual(published);
  });

  it("merges each side, imports what the local side lacks and keeps conflicts in remote form", () => {
    const base = journal(item("sk-0001", started));
    const local = journal(
      item("sk-0001", started),
      item("sk-0002", started, ready),
      item("sk-0004", started, blocked),
      item("sk-0005", {
        ...started,
        data: { owner: OWNER, parent: { id: "sk-0004", repository: PROJECT } },
      }),
    );
    const remote = journal(
      item("sk-0001", started, ready),
      item("sk-0003", started),
      item("sk-0004", started, ready),
    );
    const { conflicts, diverged, incoming, merged } = reconcile(base, local, remote);
    expect(diverged).toEqual(["sk-0004"]);
    expect(conflicts).toEqual(["sk-0004", "sk-0005"]);
    expect([...incoming]).toEqual([
      ["sk-0001", [ready]],
      ["sk-0003", [started]],
    ]);
    expect([...merged.keys()].sort()).toEqual(["sk-0001", "sk-0002", "sk-0003", "sk-0004"]);
    expect(merged.get("sk-0004")).toEqual(remote.get("sk-0004"));
    expect(merged.get("sk-0002")).toEqual(local.get("sk-0002"));
  });

  it("holds a diverged item until a resolution settles it", () => {
    const local = journal(item("sk-0001", started, blocked));
    const remote = journal(item("sk-0001", started, ready));
    const held = new Set(["sk-0001"]);
    expect(reconcile(remote, local, remote, undefined, { held }).diverged).toEqual(["sk-0001"]);
    const kept = reconcile(remote, local, remote, undefined, {
      held,
      resolve: new Map([["sk-0001", "local"]]),
    });
    expect(kept).toMatchObject({ conflicts: [], diverged: [], resolved: ["sk-0001"] });
    expect(kept.merged.get("sk-0001")).toEqual(local.get("sk-0001"));
    const taken = reconcile(remote, local, remote, undefined, {
      held,
      resolve: new Map([["sk-0001", "published"]]),
    });
    expect(taken.incoming.get("sk-0001")).toEqual([ready]);
    expect(taken.merged.get("sk-0001")).toEqual(item("sk-0001", started, ready, blocked));
  });

  it("keeps the published history of a finished item whose local records were pruned", () => {
    const pruned = journal(item("sk-0001", finished));
    const open = journal(item("sk-0001", started, ready));
    const full = journal(item("sk-0001", started, ready, finished));
    // The finish was published before the prune, or recorded offline and published after it.
    for (const remote of [full, open]) {
      const { diverged, incoming, merged } = reconcile(remote, pruned, remote);
      expect(diverged).toEqual([]);
      expect([...incoming]).toEqual([]);
      expect(merged).toEqual(full);
    }
    // An entry this clone never saw still conflicts with an unpublished finish.
    const unseen = journal(item("sk-0001", started));
    expect(reconcile(unseen, pruned, open).diverged).toEqual(["sk-0001"]);
  });

  it("publishes no local entry after a published close, in the resolving and in later syncs", () => {
    const remote = journal(item("sk-0001", started, finished));
    const resolved = reconcile(
      remote,
      journal(item("sk-0001", started, blocked)),
      remote,
      undefined,
      {
        held: new Set(["sk-0001"]),
        resolve: new Map([["sk-0001", "published"]]),
      },
    );
    expect(resolved.incoming.get("sk-0001")).toEqual([finished]);
    expect(resolved.merged).toEqual(remote);
    const imported = journal(item("sk-0001", started, blocked, finished));
    const later = reconcile(remote, imported, remote);
    expect(later.diverged).toEqual([]);
    expect([...later.incoming]).toEqual([]);
    expect(later.merged).toEqual(remote);
    expect(reason(() => validate(later.merged, PROJECT, "the merged journal"))).toBeNull();
  });

  it("applies a resolution only to a held item", () => {
    const local = journal(item("sk-0001", started));
    const remote = journal(item("sk-0001", started, ready));
    const resolve = new Map([["sk-0001", "local" as const]]);
    const free = reconcile(new Map(), local, remote, undefined, { resolve });
    expect(free).toMatchObject({ resolved: [] });
    expect(free.merged.get("sk-0001")).toEqual(remote.get("sk-0001"));
    const held = reconcile(remote, local, remote, undefined, {
      held: new Set(["sk-0001"]),
      resolve,
    });
    expect(held).toMatchObject({ resolved: ["sk-0001"] });
    expect(held.merged.get("sk-0001")).toEqual(local.get("sk-0001"));
  });

  it("neither shares nor imports an item without a work file", () => {
    const local = journal(item("sk-0001", started), item("sk-0002", started));
    const remote = journal(item("sk-0003", started), item("sk-0004", started, ready));
    const exists = (id: string) => id === "sk-0002" || id === "sk-0003";
    const { conflicts, incoming, merged } = reconcile(new Map(), local, remote, () => false, {
      exists,
    });
    // Only items with a work file reach `admit`, which refuses both here.
    expect(conflicts).toEqual(["sk-0002", "sk-0003"]);
    expect([...incoming.keys()]).toEqual([]);
    expect([...merged.keys()].sort()).toEqual(["sk-0003", "sk-0004"]);
    expect(merged.get("sk-0004")).toEqual(remote.get("sk-0004"));
  });

  it("refuses a remote that lost an item the clone saw, and an item `admit` refuses", () => {
    const base = journal(item("sk-0001", started, ready));
    expect(() => reconcile(base, base, journal())).toThrow("work-journal-history-lost");
    expect(reconcile(base, base, journal(), undefined, { restarted: true }).merged).toEqual(base);
    const remote = journal(item("sk-0002", started));
    const { conflicts, merged } = reconcile(new Map(), new Map(), remote, () => false);
    expect(conflicts).toEqual(["sk-0002"]);
    expect(merged.get("sk-0002")).toEqual(remote.get("sk-0002"));
  });
});

describe("journal validation", () => {
  it("names the item and the rule it breaks", () => {
    const check = (...entries: Entry[]) =>
      reason(() => validate(journal(item("sk-0001", ...entries)), PROJECT, "the journal"));
    expect(check(started, ready, finished)).toBeNull();
    expect(check(started, unblocked)).toBe(
      "work-journal-invalid: the journal: sk-0001: work.unblocked: without a block",
    );
    expect(check(started, finished, ready)).toBe(
      "work-journal-invalid: the journal: sk-0001: work.ready: follows the close",
    );
    expect(check(started, { ...finished, data: { owner: OWNER, sha: "not-a-sha" } })).toBe(
      "work-journal-invalid: the journal: sk-0001: work.finished: sha is not the commit of a done finish",
    );
    expect(check(started, entry("work.evidence", { sha: "a".repeat(40), stage: "merged" }))).toBe(
      "work-journal-invalid: the journal: sk-0001: work.evidence: not a shared kind",
    );
    // The coordinator may start another role's item.
    expect(check({ ...started, crew: "other-role" })).toBeNull();
  });

  it("refuses items that are each other's parent", () => {
    const child = (id: string, parent: string) =>
      item(id, { ...started, data: { owner: OWNER, parent: { id: parent, repository: PROJECT } } });
    const check = (...items: Item[]) =>
      reason(() => validate(journal(...items), PROJECT, "the merged journal"));
    const first = child("sk-0001", "sk-0002");
    expect(check(first, item("sk-0002", started))).toBeNull();
    expect(check(first, child("sk-0002", "sk-0001"))).toContain("work-dependency-cycle");
  });

  it("names an item whose ID is not a work ID, and keeps only the valid items", () => {
    const slug = { ...item("sk-0001", started), id: "dns-renewal" };
    const items = new Map([
      ["dns-renewal", slug],
      ["sk-0001", item("sk-0001", started)],
    ]);
    expect(reason(() => validate(items, PROJECT, "the journal at 0123abc"))).toBe(
      "work-journal-invalid: the journal at 0123abc: dns-renewal: the ID is not a work ID, " +
        "such as ck-0001",
    );
    expect([...validItems(items, PROJECT).keys()]).toEqual(["sk-0001"]);
  });
});

describe("Git query statuses", () => {
  const tip = "a".repeat(40);

  function withGit(
    status: number | null,
    body: (git: ReturnType<typeof transport>, root: string) => void,
  ) {
    const root = mkdtempSync(join(tmpdir(), "ck-sync-status-"));
    try {
      let path = join(root, "missing");
      if (status !== null) {
        const bin = join(root, "bin");
        mkdirSync(bin);
        writeFileSync(
          join(bin, "git"),
          `#!/bin/sh\necho "$@" > "$CK_SYNC_ARGS"\nexit ${status}\n`,
          { mode: 0o755 },
        );
        path = bin;
      }
      body(
        transport(
          root,
          { PATH: path, CK_SYNC_ARGS: join(root, "args") },
          "origin",
          "refs/heads/coordination-kit-work",
        ),
        root,
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  }

  it("reads a commit as missing only when a quiet revision query ends with status 1", () => {
    withGit(0, (git) => expect(git.has(tip)).toBe(true));
    withGit(1, (git, root) => {
      expect(git.has(tip)).toBe(false);
      expect(readFileSync(join(root, "args"), "utf8").trim()).toBe(
        `rev-parse --verify --quiet ${tip}^{commit}`,
      );
    });
    for (const status of [2, 128]) {
      withGit(status, (git) =>
        expect(reason(() => git.has(tip))).toBe("work-git-failed: git rev-parse"),
      );
    }
  });

  it("propagates a spawn failure", () => {
    withGit(null, (git) =>
      expect(reason(() => git.has(tip))).toBe("work-git-failed: git rev-parse"),
    );
  });
});

describe("Git failures", () => {
  const unreachable = "work-remote-unreachable";
  const denied = "work-remote-denied";
  const moved = "work-push-unconfirmed";
  const failed = "work-git-failed";
  const lost = "fatal: Could not read from remote repository.";
  const url = "fatal: unable to access 'https://remote.invalid/x.git/'";
  it.each([
    ["fetch", `${url}: Could not resolve host: remote.invalid`, unreachable],
    [
      "fetch",
      `ssh: Could not resolve hostname remote.invalid: Name or service not known\n${lost}`,
      unreachable,
    ],
    [
      "fetch",
      "ssh: Could not resolve hostname remote.invalid: Temporary failure in name resolution",
      unreachable,
    ],
    [
      "fetch",
      `ssh: connect to host remote.invalid port 22: Connection refused\n${lost}`,
      unreachable,
    ],
    ["fetch", "ssh: connect to host remote.invalid port 22: Connection timed out", unreachable],
    ["ls-remote", "ssh: connect to host remote.invalid port 22: Operation timed out", unreachable],
    ["fetch", `${url}: Recv failure: Connection reset by peer`, unreachable],
    ["fetch", "ssh: connect to host remote.invalid port 22: Network is unreachable", unreachable],
    ["fetch", "ssh: connect to host remote.invalid port 22: No route to host", unreachable],
    ["fetch", `${url}: Failed to connect to remote.invalid port 443 after 3 ms`, unreachable],
    ["fetch", `${url}: Couldn't connect to server`, unreachable],
    [
      "fetch",
      "error: RPC failed; HTTP 502 curl 22 The requested URL returned error: 502",
      unreachable,
    ],
    ["fetch", "error: RPC failed; curl 18 transfer closed with outstanding read data", unreachable],
    ["fetch", "fatal: early EOF", unreachable],
    ["push", `Connection closed by 192.0.2.1 port 22\n${lost}`, unreachable],
    ["push", "kex_exchange_identification: read: Connection reset by peer", unreachable],
    ["fetch", `git@remote.invalid: Permission denied (publickey).\n${lost}`, denied],
    ["push", `ERROR: Permission to owner/repo.git denied to someone.\n${lost}`, denied],
    ["push", "remote: HTTP Basic: Access denied", denied],
    ["fetch", "fatal: Authentication failed for 'https://remote.invalid/x.git/'", denied],
    [
      "fetch",
      "fatal: could not read Username for 'https://remote.invalid': terminal prompts disabled",
      denied,
    ],
    ["fetch", `${url}: The requested URL returned error: 403`, denied],
    ["fetch", `${url}: The requested URL returned error: 401`, denied],
    ["fetch", `Host key verification failed.\n${lost}`, denied],
    ["push", " ! [rejected]        abc -> coordination-kit-work (fetch first)", moved],
    ["push", " ! [rejected]        abc -> coordination-kit-work (non-fast-forward)", moved],
    ["push", " ! [rejected]        abc -> coordination-kit-work (stale info)", moved],
    [
      "push",
      "remote: error: cannot lock ref 'refs/heads/coordination-kit-work': is at 2d57 but expected 5ade",
      moved,
    ],
    [
      "push",
      " ! [remote rejected] abc -> coordination-kit-work (pre-receive hook declined)",
      failed,
    ],
    ["fetch", "error: cannot lock ref 'refs/remotes/origin/x': Permission denied", failed],
    ["fetch", `fatal: '/x' does not appear to be a git repository\n${lost}`, failed],
    ["update-ref", "fatal: unable to connect: Connection refused", failed],
  ])("%s: %s is %s", (command, stderr, code) => {
    const remote = ["fetch", "ls-remote", "push"].includes(command);
    expect(gitFailure(command, stderr, false, remote).code).toBe(code);
  });

  it("names Git's own message and drops URL credentials from the reason", () => {
    const failure = gitFailure(
      "fetch",
      "remote: denied\nfatal: Authentication failed for 'https://user:secret@remote.invalid/x.git/'",
      false,
      true,
    );
    expect(failure.reason).toBe(
      "git fetch: fatal: Authentication failed for 'https://remote.invalid/x.git/'",
    );
    expect(gitFailure("fetch", "", true, true).code).toBe(unreachable);
    expect(gitFailure("fetch", "error: one\nerror: two", false, true).reason).toBe(
      "git fetch: error: one",
    );
  });
});
