import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { join } from "node:path";

import { GIT_OBJECT_ID, sha256Hex } from "../core/ids.ts";
import { isRecord } from "../core/validate.ts";
import { canonicalJson } from "../store/eventCodec.ts";
import { ensure, ReasonedStoreError, reasonLine } from "../store/types.ts";
import { type Entry, entryKey, type Item, type Journal } from "./journal.ts";
import { ITEM_ID } from "./projects.ts";

/**
 * The work journal branch of a project: `coordination-kit-work` for the project at its checkout
 * root, `coordination-kit-work-<project>` for a project in a subdirectory, so projects sharing a
 * checkout keep separate journals.
 */
export function journalBranch(project: { readonly id: string; readonly within: string }): string {
  return project.within === ""
    ? "refs/heads/coordination-kit-work"
    : `refs/heads/coordination-kit-work-${project.id}`;
}
/** The trailer of a restarted journal's root commit that names the previous journal's tip. */
const PREVIOUS_TIP = "Coordination-Kit-Previous-Tip";
const same = (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);

/** An item's entries by their store key: one start and one close per item, else by content. */
function keyed(item: Item): Map<string, Entry> {
  return new Map(item.entries.map((entry) => [entryKey(item, entry), entry]));
}

const isClosed = (item: Item) => item.entries.some(({ kind }) => kind === "work.finished");

/**
 * `remote` followed by the entries of `local` whose keys it lacks, or `remote` alone when it is
 * closed, because nothing may follow a close.
 */
function union(remote: Item, local: Item): Item {
  if (isClosed(remote)) {
    return remote;
  }
  const published = keyed(remote);
  return {
    ...remote,
    entries: [
      ...remote.entries,
      ...local.entries.filter((entry) => !published.has(entryKey(local, entry))),
    ],
  };
}

/**
 * The item the local and remote sides agree on, or undefined for a conflict. Entries match by
 * store key. The sides agree when only one of them added entries since `base`, the item as this
 * clone last saw it published, and every entry both hold is the same or is the published one this
 * clone already saw. The agreed item is `remote` followed by the local entries it lacks. A remote
 * that dropped an entry this clone saw published is a conflict.
 */
export function combine(base: Item | undefined, local: Item, remote: Item): Item | undefined {
  const mine = keyed(local);
  const published = keyed(remote);
  const seen = base === undefined ? new Map<string, Entry>() : keyed(base);
  let remoteAdded = false;
  for (const [key, entry] of published) {
    const own = mine.get(key);
    if (own === undefined) {
      // `store prune` keeps only the close of a finished item: an entry seen before is not new.
      remoteAdded ||= !(isClosed(local) && seen.has(key));
    } else if (!same(own, entry) && !(seen.has(key) && same(seen.get(key), entry))) {
      return undefined;
    }
  }
  let localAdded = false;
  for (const key of mine.keys()) {
    if (!published.has(key)) {
      if (seen.has(key)) {
        return undefined;
      }
      localAdded = true;
    }
  }
  return remoteAdded && localAdded ? undefined : union(remote, local);
}

/** Refuse a published journal that dropped an item this clone saw published. */
function requireHistory(base: Journal, remote: Journal): void {
  for (const id of base.keys()) {
    if (!remote.has(id)) {
      throw new ReasonedStoreError(
        "work-journal-history-lost",
        `the published journal dropped ${id}, which this clone saw published`,
      );
    }
  }
}

/** The IDs of the items that name each item of their own project as their parent. */
function childrenByParent(items: readonly Item[]): Map<string, Set<string>> {
  const children = new Map<string, Set<string>>();
  for (const item of items) {
    for (const { data } of item.entries) {
      const parent = data.parent as { repository: string; id: string } | undefined;
      if (parent?.repository === item.repository) {
        if (!children.has(parent.id)) {
          children.set(parent.id, new Set());
        }
        children.get(parent.id)!.add(item.id);
      }
    }
  }
  return children;
}

/** How `work sync --resolve` settles a conflicting item. */
export type Resolution = "local" | "published";

/**
 * Three-way reconcile of a project's journal: the last tip this clone saw (`base`), the local items
 * and the remote tip. Returns the merged journal to publish, the entries each open local item lacks
 * (`incoming`), the `diverged` IDs, where both sides changed the item, and the `conflicts`: the
 * diverged items, items `admit` refuses and every item that depends on one. A conflicting item
 * keeps its remote form and imports nothing; the local form is never published or replaced.
 * `restarted` marks a remote that restarted the journal `base` came from. An item `exists` refuses,
 * one without a work file on the default branch, is neither shared nor imported: its published
 * form, if any, stays as it is.
 * `held` items diverged in an earlier sync and stay diverged until the sides are the same or
 * `resolve` settles them; it applies only to held items. `local` publishes the local form;
 * `published` imports the published entries the local side lacks and publishes the local entries
 * the published side lacks, unless that is closed.
 */
export function reconcile(
  base: Journal,
  local: Journal,
  remote: Journal,
  admit: (item: Item) => boolean = () => true,
  options: {
    readonly held?: ReadonlySet<string>;
    readonly resolve?: ReadonlyMap<string, Resolution>;
    readonly restarted?: boolean;
    readonly exists?: (id: string) => boolean;
  } = {},
) {
  const exists = options.exists ?? (() => true);
  const held = options.held ?? new Set<string>();
  const resolve = options.resolve ?? new Map<string, Resolution>();
  const merged = new Map(remote);
  const incoming = new Map<string, Entry[]>();
  const conflicts = new Set<string>();
  const diverged = new Set<string>();
  const resolved = new Set<string>();
  // A restarted journal starts without the old one's items; any other remote keeps every item.
  if (options.restarted !== true) {
    requireHistory(base, remote);
  }
  for (const [id, item] of local) {
    if (exists(id) === false) {
      continue;
    }
    const current = remote.get(id);
    if (!current) {
      merged.set(id, item);
      continue;
    }
    if (same(item, current)) {
      continue;
    }
    const choice = held.has(id) ? resolve.get(id) : undefined;
    let next = held.has(id) ? undefined : combine(base.get(id), item, current);
    if (choice !== undefined) {
      resolved.add(id);
      next = choice === "local" ? item : union(current, item);
    }
    if (!next) {
      diverged.add(id);
      continue;
    }
    merged.set(id, next);
    const have = keyed(item);
    const lacking = next.entries.filter((entry) => !have.has(entryKey(item, entry)));
    // Nothing may follow a close, so a closed local item imports nothing.
    if (lacking.length > 0 && !isClosed(item)) {
      incoming.set(id, lacking);
    }
  }
  for (const [id, item] of remote) {
    if (!local.has(id) && exists(id)) {
      incoming.set(id, item.entries);
    }
  }
  for (const [id, item] of merged) {
    if ((incoming.has(id) || !remote.has(id) || !same(item, remote.get(id))) && !admit(item)) {
      conflicts.add(id);
    }
  }
  // A dependent must never become attached to the other side's contested ID.
  const children = childrenByParent([...local.values(), ...remote.values()]);
  for (const id of diverged) {
    conflicts.add(id);
  }
  // A resolution the work file refuses is not applied: the item stays held.
  for (const id of resolved) {
    if (conflicts.has(id)) {
      resolved.delete(id);
      diverged.add(id);
    }
  }
  const contested = new Set(conflicts);
  for (const id of contested) {
    for (const child of children.get(id) ?? []) {
      contested.add(child);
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
  const sorted = (ids: Set<string>) => [...ids].sort();
  return {
    conflicts: sorted(conflicts),
    diverged: sorted(diverged),
    incoming,
    merged,
    resolved: sorted(resolved),
  };
}
/**
 * Git's messages for a remote it could not reach: name resolution, a refused, reset, closed or
 * timed-out connection, an unreachable network, a server error or a transfer cut short. A later
 * retry can clear these.
 */
const UNREACHABLE = [
  /could not resolve host/i,
  /returned error: 5\d\d/i,
  /rpc failed/i,
  /early eof/i,
  /connection closed by /i,
  /kex_exchange_identification/i,
  /could not resolve hostname/i,
  /temporary failure in name resolution/i,
  /name or service not known/i,
  /connection refused/i,
  /connection timed out/i,
  /operation timed out/i,
  /connection reset/i,
  /network is unreachable/i,
  /no route to host/i,
  /failed to connect to/i,
  /couldn't connect to server/i,
];

/** Git's messages for credentials or access the remote refused. A retry repeats these. */
const DENIED = [
  /permission denied \(/i,
  /permission to \S+ denied/i,
  /authentication failed/i,
  /access denied/i,
  /could not read (username|password)/i,
  /terminal prompts disabled/i,
  /returned error: 40[13]/i,
  /host key verification failed/i,
];

/** Git's messages for a push the remote rejected because its branch moved. */
const MOVED = [
  /\[rejected\]/,
  /non-fast-forward/i,
  /fetch first/i,
  /stale info/i,
  // The branch moved between the remote's advertisement and its update.
  /cannot lock ref .*: is at [0-9a-f]+ but expected [0-9a-f]+/i,
];

/**
 * The refusal for a failed Git step: a fetch or push that could not reach the remote is the
 * transient `work-remote-unreachable`; refused credentials or access are `work-remote-denied`;
 * a push rejected because the remote moved is `work-push-unconfirmed`; anything else is
 * `work-git-failed`.
 */
export function gitFailure(
  command: string,
  stderr: string,
  timedOut: boolean,
  remote: boolean,
): ReasonedStoreError {
  const lines = stderr.split("\n").map((text) => text.trim());
  const matched = (patterns: readonly RegExp[]) =>
    lines.find((text) => patterns.some((pattern) => pattern.test(text)));
  // Git's own summary: its first fatal line, else its first error line.
  const summary =
    lines.find((text) => text.startsWith("fatal:")) ??
    lines.find((text) => text.startsWith("error:"));
  const reason = (detail: string | undefined) => {
    const parts = [...new Set([detail, summary].filter((part) => part !== undefined))];
    const text = parts
      .join("; ")
      // Credentials in a remote URL stay out of the reason.
      .replace(/\/\/[^/@\s]+@/g, "//")
      .replace(/[^\x20-\x7e]/g, "");
    return `git ${command}${text === "" ? "" : `: ${text}`}`.slice(0, 240);
  };
  const unreachable = matched(UNREACHABLE);
  if (remote && (timedOut || unreachable !== undefined)) {
    return new ReasonedStoreError("work-remote-unreachable", reason(unreachable));
  }
  const denied = matched(DENIED);
  if (remote && denied !== undefined) {
    return new ReasonedStoreError("work-remote-denied", reason(denied));
  }
  if (command === "push" && matched(MOVED) !== undefined) {
    return new ReasonedStoreError("work-push-unconfirmed", "the remote journal branch moved");
  }
  return new ReasonedStoreError("work-git-failed", reason(undefined));
}

/** The Git commands that reach the remote. */
const REMOTE_COMMANDS = new Set(["fetch", "ls-remote", "push"]);
const ITEM_KEYS = new Set(["entries", "id", "repository", "schema"]);

/** The top-level object shape of a portable item; journal validation checks its contents. */
function itemObject(value: unknown): value is Item {
  return isRecord(value) && Object.keys(value).every((key) => ITEM_KEYS.has(key));
}

/** Parse one published item without exposing parser messages that can quote its data. */
function parseJournalItem(raw: string, commit: string, id: string): Item {
  try {
    const item: unknown = JSON.parse(raw);
    if (itemObject(item) && raw === canonicalJson(item)) {
      return item;
    }
  } catch {
    // The same sanitized refusal covers JSON syntax and canonicalization failures.
  }
  throw new ReasonedStoreError(
    "work-journal-item-invalid",
    reasonLine(`the journal at ${commit} holds ${id}.json, which is not a journal item`),
  );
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
  function runGit(args: string[], input?: string): SpawnSyncReturns<string> {
    return spawnSync("git", args, {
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
  }
  function gitOutput(args: string[], result: SpawnSyncReturns<string>): string {
    if (result.error !== undefined || result.status !== 0) {
      const command = args[0]!;
      throw gitFailure(
        command,
        result.stderr ?? "",
        (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT",
        REMOTE_COMMANDS.has(command),
      );
    }
    return result.stdout.trimEnd();
  }
  function git(args: string[], input?: string): string {
    return gitOutput(args, runGit(args, input));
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
        if (!match || !ITEM_ID.test(match[2]!) || items.has(match[2]!)) {
          throw new ReasonedStoreError(
            "work-journal-tree-invalid",
            reasonLine(`the journal at ${commit} holds ${line.split("\t")[1] ?? line}`),
          );
        }
        const raw = git(["cat-file", "blob", match[1]!]);
        const item = parseJournalItem(raw, commit, match[2]!);
        items.set(match[2]!, item);
      }
    }
    cache.set(commit, items);
    return items;
  }
  /**
   * Whether `commit` is a commit in the local repository. Unlike `cat-file`, quiet `rev-parse`
   * reports a missing object with status 1, which `succeeds` accepts as a negative answer.
   */
  function has(commit: string): boolean {
    return (
      GIT_OBJECT_ID.test(commit) &&
      succeeds(["rev-parse", "--verify", "--quiet", `${commit}^{commit}`])
    );
  }
  /** Whether a Git query succeeded; its expected status 1 means no. Other failures propagate. */
  function succeeds(args: string[]): boolean {
    const result = runGit(args);
    if (result.error === undefined && result.status === 1) {
      return false;
    }
    gitOutput(args, result);
    return true;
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
   * recorded tip. A `base` missing from the local repository after the fetch is not checked.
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
      // A base this clone no longer holds, even after the fetch, counts as none: a first sync.
      if (base && has(base) && !succeeds(["merge-base", "--is-ancestor", base, tip])) {
        const previous = restartOf(tip);
        if (
          previous !== null &&
          (previous === base ||
            // A tip that this clone does not hold cannot prove that it contains `base`.
            (has(previous) && succeeds(["merge-base", "--is-ancestor", base, previous])))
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
    git(["push", "--no-follow-tags", "--recurse-submodules=no", remote, `${commit}:${branch}`]);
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
  return { fetch, has, pin, publish, read };
}

export function cursorPath(directory: string, project: string) {
  return join(directory, `work-sync-${sha256Hex(project)}.json`);
}
