import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { GIT_OBJECT_ID } from "../core/ids.ts";
import { canonicalJson, sha256 } from "../store/eventCodec.ts";
import { ensure, ReasonedStoreError } from "../store/types.ts";
import { ITEM_ID } from "./apps.ts";
import type { Entry, Item, Journal } from "./journal.ts";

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
/** The trailer of a restarted journal's root commit that names the previous journal's tip. */
export const PREVIOUS_TIP = "Coordination-Kit-Previous-Tip";
const same = (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);

/** Whether `left` is `right` or the start of it: a journal only grows. */
function prefix(left: readonly Entry[], right: readonly Entry[]): boolean {
  return left.length <= right.length && same(left, right.slice(0, left.length));
}

/** Whether `next` continues `prior`. */
export function advance(prior: Item, next: Item): boolean {
  return prefix(prior.entries, next.entries);
}

/**
 * The item two sides agree on: the longer when one continues the other, else undefined, a
 * conflict. With a `base`, the local side must also continue it or be the start of it.
 */
export function combine(base: Item | undefined, left: Item, right: Item): Item | undefined {
  if (base && !advance(base, left) && !advance(left, base)) {
    return undefined;
  }
  if (advance(left, right)) {
    return right;
  }
  return advance(right, left) ? left : undefined;
}

/**
 * Three-way reconcile of an app's journal: the last tip this clone saw (`base`), the local items
 * and the remote tip. Returns the merged journal to publish, the entries each local item lacks
 * (`incoming`), the `diverged` IDs, where neither side continues the other and the published side
 * wins, and the `conflicts`, items `admit` refuses. Diverged and conflicting items keep their
 * remote form and import nothing; every item that depends on one is a conflict until the next sync.
 */
export function reconcile(
  base: Journal,
  local: Journal,
  remote: Journal,
  admit: (item: Item) => boolean = () => true,
) {
  const merged = new Map(remote);
  const incoming = new Map<string, Entry[]>();
  const conflicts = new Set<string>();
  const diverged = new Set<string>();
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
      diverged.add(id);
      continue;
    }
    merged.set(id, next);
    incoming.set(id, next.entries.slice(item.entries.length));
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
  const held = new Set([...diverged, ...conflicts]);
  for (const id of held) {
    for (const child of children.get(id) ?? []) {
      held.add(child);
      if (!diverged.has(child)) {
        conflicts.add(child);
      }
    }
    incoming.delete(id);
    const current = remote.get(id);
    if (current) {
      merged.set(id, current);
    } else {
      merged.delete(id);
    }
  }
  return { conflicts: [...conflicts].sort(), diverged: [...diverged].sort(), incoming, merged };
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
        const item = JSON.parse(raw) as Item & { receipt?: unknown };
        ensure(
          raw === canonicalJson(item) &&
            Object.keys(item).every((k) =>
              ["entries", "id", "receipt", "repository", "schema"].includes(k),
            ),
          "work-journal-item-invalid",
        );
        // Journals published before Coordination Kit 21 may hold stage evidence and receipts;
        // neither is shared any longer.
        const { entries, id, repository, schema } = item;
        items.set(match[2]!, {
          entries: Array.isArray(entries)
            ? entries.filter((entry) => entry?.kind !== "work.evidence")
            : entries,
          id,
          repository,
          schema,
        });
      }
    }
    cache.set(commit, items);
    return items;
  }
  function succeeds(args: string[]): boolean {
    try {
      git(args);
      return true;
    } catch {
      return false;
    }
  }
  /** The previous tip the root commit of `tip` records as a restarted journal, or null. */
  function restartOf(tip: string): string | null {
    const root = git(["rev-list", "--max-parents=0", tip]).split("\n")[0]!;
    const message = git(["cat-file", "commit", root]);
    const match = new RegExp(`^${PREVIOUS_TIP}: ([0-9a-f]+)$`, "m").exec(message);
    return match && GIT_OBJECT_ID.test(match[1]!) ? match[1]! : null;
  }
  /**
   * Fetch the branch tip, or null when the branch is absent. An existing branch must still
   * contain `base`, the tip the cursor recorded, or restart the journal from it: its root commit
   * records `base`, or a later tip that contains it, as the previous tip. `restart` is that
   * recorded tip.
   */
  function fetch(base: string | null): { tip: string | null; restart: string | null } {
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
      if (base && !succeeds(["merge-base", "--is-ancestor", base, tip])) {
        const previous = restartOf(tip);
        if (
          previous !== null &&
          (previous === base || succeeds(["merge-base", "--is-ancestor", base, previous]))
        ) {
          return { restart: previous, tip };
        }
        throw new ReasonedStoreError(
          "work-journal-diverged",
          `${branch} no longer contains ${base}; it was rewritten`,
        );
      }
    }
    return { restart: null, tip };
  }
  /**
   * Publish `items` on top of `tip`. A fresh journal, without a tip, started after `previous`
   * records it in its root commit.
   */
  function publish(items: Journal, tip: string | null, previous: string | null = null) {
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
      !tip && previous
        ? `Restart work journal\n\n${PREVIOUS_TIP}: ${previous}`
        : "Synchronize work journal",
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
