import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { type Layout, rootApp } from "../core/configuration/layout.ts";
import { readJsonIfExists } from "../core/files/durable.ts";
import { GIT_OBJECT_ID } from "../core/ids.ts";
import type { Store } from "../store/db.ts";
import { canonicalJson, sha256 } from "../store/eventCodec.ts";
import { ensure, ReasonedStoreError, StoreError } from "../store/types.ts";
import { ITEM_ID } from "./apps.ts";
import {
  compact,
  type Entry,
  type Item,
  type Journal,
  localItems,
  retained,
  terminal,
} from "./journal.ts";

/**
 * The work journal branch of an app: `coordination-kit-work` for the app at its checkout root,
 * `coordination-kit-work-<app>` for an app in a subdirectory, so apps sharing a checkout keep
 * separate journals.
 */
export function journalBranch(app: { readonly id: string; readonly within: string }): string {
  return app.within === ""
    ? "refs/heads/coordination-kit-work"
    : `refs/heads/coordination-kit-work-${app.id}`;
}
const same = (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);
export function prefix(left: Entry[], right: Entry[]) {
  return left.length <= right.length && same(left, right.slice(0, left.length));
}
// Landing corrections are ordered. Independent stage proofs are a set and may arrive late.
const proof = (e: Entry) => e.kind === "work.evidence" && e.data.stage !== "merged";
const lifecycle = (item: Item) => item.entries.filter((e) => !proof(e));
const proofKey = (e: Entry) => canonicalJson(e.data);
function contains(item: Item, prior: Item) {
  const keys = new Set(item.entries.filter(proof).map(proofKey));
  return prior.entries.filter(proof).every((e) => keys.has(proofKey(e)));
}
function advance(prior: Item, next: Item) {
  if (!contains(next, prior)) {
    return false;
  }
  if (prior.receipt) {
    return prior.receipt === next.receipt && prefix(lifecycle(prior), lifecycle(next));
  }
  if (!next.receipt) {
    return prefix(lifecycle(prior), lifecycle(next));
  }
  if (prior.entries.some(terminal)) {
    return advance(compact(prior), next);
  }
  // Compaction only elides intermediate stages. Admission and ownership survive.
  return prefix(lifecycle(prior).filter(retained), lifecycle(next));
}
function combine(base: Item | undefined, left: Item, right: Item): Item | undefined {
  if (base && !advance(base, left) && !advance(left, base)) {
    return undefined;
  }
  const l = lifecycle(left),
    r = lifecycle(right);
  let winner: Item;
  if (left.receipt || right.receipt) {
    const receipt = right.receipt ? right : left;
    const other = right.receipt ? left : right;
    if (!other.entries.some(terminal) && (!base || !same(lifecycle(base), lifecycle(other)))) {
      return undefined;
    }
    if (!advance({ ...other, entries: lifecycle(other) }, receipt)) {
      return undefined;
    }
    winner = receipt;
  } else if (prefix(l, r)) {
    winner = right;
  } else if (prefix(r, l)) {
    winner = left;
  } else {
    return undefined;
  }
  const seen = new Set<string>();
  const proofs = [...right.entries, ...left.entries].filter(proof).filter((e) => {
    const key = proofKey(e);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
  return { ...winner, entries: [...lifecycle(winner), ...proofs] };
}
function missing(item: Item, prior: Item) {
  const seen = new Set(prior.entries.filter(proof).map(proofKey));
  const before = item.receipt ? lifecycle(prior).filter(retained) : lifecycle(prior);
  return [
    ...lifecycle(item).slice(before.length),
    ...item.entries.filter((e) => proof(e) && !seen.has(proofKey(e))),
  ];
}
export function reconcile(
  base: Journal,
  local: Journal,
  remote: Journal,
  admit: (item: Item) => boolean = () => true,
) {
  const merged = new Map(remote);
  const incoming = new Map<string, Entry[]>();
  const conflicts = new Set<string>();
  for (const [id, b] of base) {
    const current = remote.get(id);
    ensure(current && advance(b, current), "work-journal-history-lost");
  }
  for (const [id, item] of local) {
    const current = remote.get(id);
    if (!current) {
      merged.set(id, item);
      continue;
    }
    if (same(item, current)) {
      continue;
    }
    const next = combine(base.get(id), item, current);
    if (!next) {
      conflicts.add(id);
      continue;
    }
    merged.set(id, next);
    incoming.set(id, missing(next, item));
  }
  for (const [id, item] of remote) {
    if (!local.has(id)) {
      incoming.set(id, item.entries);
    }
  }
  for (const [id, item] of merged) {
    if ((incoming.has(id) || !remote.has(id) || !same(item, remote.get(id))) && !admit(item)) {
      conflicts.add(id);
    }
  }
  // A dependent must never become attached to the other side's contested ID.
  const children = new Map<string, Set<string>>();
  for (const item of [...local.values(), ...remote.values()]) {
    for (const { data } of item.entries) {
      const parent = data.parent as { repository: string; id: string } | undefined;
      const deps =
        parent?.repository === item.repository ? [parent.id] : ((data.dependsOn ?? []) as string[]);
      for (const dep of deps) {
        if (!children.has(dep)) {
          children.set(dep, new Set());
        }
        children.get(dep)!.add(item.id);
      }
    }
  }
  for (const id of conflicts) {
    for (const child of children.get(id) ?? []) {
      conflicts.add(child);
    }
    incoming.delete(id);
    const current = remote.get(id);
    if (current) {
      merged.set(id, current);
    } else {
      merged.delete(id);
    }
  }
  return { conflicts: [...conflicts].sort(), incoming, merged };
}
// Use plumbing so neither the source index nor a checked-out branch participates.
export function transport(
  root: string,
  environment: NodeJS.ProcessEnv,
  remote: string,
  branch: string,
) {
  const env = Object.fromEntries(
    Object.entries(environment).filter(([key]) => !key.startsWith("GIT_")),
  );
  function git(args: string[], input?: string) {
    const result = spawnSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: {
        ...env,
        GIT_NO_LAZY_FETCH: "1",
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_TERMINAL_PROMPT: "0",
      },
      input,
      maxBuffer: 64 * 1024 * 1024,
      timeout: 60000,
    });
    if (result.status !== 0) {
      throw new ReasonedStoreError("work-git-failed", `git ${args[0]}`);
    }
    return result.stdout.trimEnd();
  }
  const cache = new Map<string, Journal>();
  function read(commit: string | null): Journal {
    const items: Journal = new Map();
    if (commit === null) {
      return items;
    }
    ensure(GIT_OBJECT_ID.test(commit), "work-journal-tip-invalid");
    if (cache.has(commit)) {
      return cache.get(commit)!;
    }
    const lines = git(["ls-tree", commit]);
    if (lines) {
      for (const line of lines.split("\n")) {
        const match = /^100644 blob ([a-f0-9]+)\t([a-z0-9-]+)\.json$/.exec(line);
        ensure(
          match && ITEM_ID.test(match[2]!) && !items.has(match[2]!),
          "work-journal-tree-invalid",
        );
        const raw = git(["cat-file", "blob", match[1]!]);
        const item = JSON.parse(raw) as Item;
        ensure(
          raw === canonicalJson(item) &&
            Object.keys(item).every((k) =>
              ["entries", "id", "receipt", "repository", "schema"].includes(k),
            ),
          "work-journal-item-invalid",
        );
        items.set(match[2]!, item);
      }
    }
    cache.set(commit, items);
    return items;
  }
  function fetch(base: string | null) {
    const tip = git(["ls-remote", "--refs", remote, branch]).split("\t")[0] || null;
    if (tip) {
      ensure(GIT_OBJECT_ID.test(tip), "work-journal-tip-invalid");
      git([
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "--no-recurse-submodules",
        remote,
        branch,
      ]);
      if (base) {
        git(["merge-base", "--is-ancestor", base, tip]);
      }
    } else {
      ensure(!base, "work-journal-branch-missing");
    }
    return tip;
  }
  function publish(items: Journal, tip: string | null) {
    const prior = tip ? cache.get(tip) : undefined;
    if (
      tip &&
      prior &&
      prior.size === items.size &&
      [...items].every(([id, item]) => prior.has(id) && same(prior.get(id), item))
    ) {
      return tip;
    }
    const tree = git(
      ["mktree"],
      [...items.keys()]
        .sort()
        .map((id) => {
          const blob = git(["hash-object", "-w", "--stdin"], `${canonicalJson(items.get(id))}\n`);
          return `100644 blob ${blob}\t${id}.json\n`;
        })
        .join(""),
    );
    if (tip && git(["rev-parse", `${tip}^{tree}`]) === tree) {
      return tip;
    }
    const commit = git([
      "commit-tree",
      tree,
      ...(tip ? ["-p", tip] : []),
      "-m",
      "Synchronize work journal",
    ]);
    try {
      git(["push", "--no-follow-tags", "--recurse-submodules=no", remote, `${commit}:${branch}`]);
    } catch {
      throw new ReasonedStoreError(
        "work-push-unconfirmed",
        "retry work sync to reconcile the remote tip",
      );
    }
    return commit;
  }
  function pin(tip: string) {
    ensure(GIT_OBJECT_ID.test(tip), "work-journal-tip-invalid");
    // Keep the reconciled tip reachable locally, one pin per journal branch.
    git([
      "update-ref",
      branch.replace("refs/heads/coordination-kit-work", "refs/coordination-kit/work-base"),
      tip,
    ]);
  }
  return { fetch, pin, publish, read };
}

export function cursorPath(directory: string, app: string) {
  return join(directory, `work-sync-${sha256(app)}.json`);
}

// A shared task may have been cancelled or replaced since this clone observed its
// candidate. Check just this item immediately before an external side effect.
export function checkSharedCandidate(
  context: {
    readonly layout: Layout;
    readonly env: NodeJS.ProcessEnv;
  },
  target: {
    readonly app: { readonly id: string; readonly within: string };
    readonly checkout: string;
    /** The checkout's only remote, or null without one. */
    readonly remote: string | null;
  },
  store: Store,
  id: string,
) {
  const { env, layout } = context;
  const repository = target.app.id;
  const cursor = readJsonIfExists(cursorPath(layout.varDir, repository)) as
    { firstPushPending?: true; tip: string | null } | undefined;
  if (cursor?.firstPushPending) {
    throw new ReasonedStoreError(
      "work-candidate-unconfirmed",
      "run work sync to reconcile the first publication",
    );
  }
  if (!cursor?.tip) {
    return;
  }
  if (target.remote === null) {
    throw new StoreError("remote-missing");
  }
  const git = transport(target.checkout, env, target.remote, journalBranch(target.app));
  const remote = git.read(git.fetch(cursor.tip)).get(id);
  const local = localItems(store, repository, {
    rootApp: rootApp(layout),
  }).get(id);
  if (!local || !remote || !same(local, remote)) {
    throw new ReasonedStoreError(
      "work-candidate-unconfirmed",
      "run work sync and verify the candidate",
    );
  }
}
