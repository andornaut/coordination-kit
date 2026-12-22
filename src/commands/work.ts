// The `work` family. An item is described by its work file on the app's default branch, which
// `work new` writes. Each verb names the item as `APP:ID`, or as `ID` in the app holding the
// working directory (or the only app).
import { parseAddress } from "../core/address.ts";
import type { Io } from "../core/cli/io.ts";
import type { Options } from "../core/cli/usage.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { findNamedWork } from "../core/discovery.ts";
import { type GitRunner, localGit } from "../core/git.ts";
import { readRegistry } from "../registry/store.ts";
import {
  CLOSED,
  collectInventory,
  incomplete,
  statusStoreFailure,
  type WorkInventory,
} from "../status/collect.ts";
import { storeUnavailableReason } from "../status/sources.ts";
import { journalRenames } from "../store/context.ts";
import { runningSessions } from "../store/sessions/running.ts";
import { ensure, ReasonedStoreError, reasonLine, StoreError } from "../store/types.ts";
import { aiReviewSucceeded, runAiReview } from "../work/aiReview.ts";
import { type App, type ItemRef, listApps, resolveItem } from "../work/apps.ts";
import { CI_TIMEOUT_MAX_SECONDS, CI_TIMEOUT_SECONDS, defaultBranchCi } from "../work/ci.ts";
import type { WorkContext } from "../work/context.ts";
import { syncAfter, syncNeedsHandling, type SyncNote } from "../work/journalSync.ts";
import {
  wakeWorkNotice,
  workBlock as blockFile,
  workClose as closeFile,
  workDrop as dropFile,
  workHistoryOf,
  workReady as readyFile,
  workReviewSettings,
  workShow as showFile,
  workTake as takeFile,
  workUnblock as unblockFile,
} from "../work/live.ts";
import { workNew as createWork } from "../work/new.ts";
import { ownerAddress } from "../workfiles/owner.ts";
import {
  duration,
  incompleteFailure,
  isoInstant,
  type Outcome,
  required,
  systemClock,
  text,
  Usage,
  type Values,
  verbFamily,
} from "./args.ts";

export const WORK_NEW_OPTIONS = {
  "ai-review": { type: "string" },
  approved: { type: "string" },
  crew: { type: "string" },
  scope: { type: "string" },
  title: { type: "string" },
} as const;
export const WORK_TAKE_OPTIONS = {
  parent: { type: "string" },
  reassign: { type: "boolean" },
  session: { type: "string" },
} as const;
export const WORK_BLOCK_OPTIONS = {
  owner: { type: "string" },
  reason: { type: "string" },
} as const;
export const WORK_READY_OPTIONS = {
  evidence: { multiple: true, type: "string" },
  summary: { type: "string" },
} as const;
export const WORK_CLOSE_OPTIONS = { "ci-timeout": { type: "string" } } as const;
export const WORK_ITEM_OPTIONS = {} as const;
export const WORK_SYNC_OPTIONS = { resolve: { multiple: true, type: "string" } } as const;
export const WORK_LIST_OPTIONS = {
  audit: { type: "boolean" },
  since: { type: "string" },
  state: { type: "string" },
} as const;

/** A linked worktree as the root would select a separate store: the root is the primary checkout. */
function primaryRoot(git: GitRunner, root: string): void {
  let linked: boolean;
  try {
    const [gitDir, common] = git(root, [
      "rev-parse",
      "--path-format=absolute",
      "--git-dir",
      "--git-common-dir",
    ])
      .trim()
      .split("\n");
    linked = gitDir !== common;
  } catch {
    return;
  }
  if (linked) {
    throw new ReasonedStoreError(
      "app-primary-root-required",
      "use --root with the primary checkout",
    );
  }
}

export function workContext(io: Io, root: string): WorkContext {
  const git = localGit(io.env);
  primaryRoot(git, root);
  const layout = loadLayout(root);
  return {
    apps: listApps(git, layout, journalRenames(io.env, layout)),
    clock: systemClock,
    cwd: io.cwd,
    ...(io.entry === undefined ? {} : { entry: io.entry }),
    env: io.env,
    git,
    layout,
  };
}

const work = verbFamily(workContext);

/** A verb over a work-file item; `positionals` counts the item ID and any arguments after it. */
function verb(
  command: string,
  options: Options,
  action: (context: WorkContext, values: Values, item: ItemRef, rest: readonly string[]) => unknown,
  positionals = 1,
  outcome?: (result: unknown) => Outcome,
) {
  return work(
    command,
    options,
    async (context, values, [id, ...rest]) => {
      const item = resolveItem(context.git, context.apps, context.cwd, id!);
      return action(context, values, item, rest);
    },
    positionals,
    outcome,
  );
}

/**
 * A state change on a work-file item: `action` records it, then the app's work sync runs when the
 * app enables `workSync`. The output adds `sync`, null when disabled. A sync that needs handling
 * exits 1 after the output; a transient failure leaves the change to the next sync and exits as
 * `outcome` says.
 */
function transition<Result extends object>(
  command: string,
  options: Options,
  action: (context: WorkContext, values: Values, item: ItemRef) => Result | Promise<Result>,
  outcome?: (result: Result) => Outcome,
) {
  return verb(
    command,
    options,
    async (context, values, item) => withSync(context, item, await action(context, values, item)),
    1,
    (result) => syncOutcome(result as Result & Synced, outcome),
  );
}

interface Synced {
  readonly sync: SyncNote | null;
}

async function withSync<Result extends object>(
  context: WorkContext,
  item: ItemRef,
  result: Result,
): Promise<Result & Synced> {
  return { ...result, sync: await syncAfter(context, item.app) };
}

function syncOutcome<Result extends Synced>(
  result: Result,
  outcome?: (result: Result) => Outcome,
): Outcome {
  return outcome?.(result) ?? (syncNeedsHandling(result.sync) ? "problems" : undefined);
}

/**
 * The owner address, `APP/CREW` or `APP` of a single-crew app, resolved to a crew key of the
 * item's app; without one, the app's default crew.
 */
function ownerOf(app: App, value: string | undefined): string {
  if (value === undefined) {
    return app.defaultCrew;
  }
  parseAddress(value);
  const owner = ownerAddress(app, value);
  ensure(owner !== null, "app-owner-unconfigured");
  return owner;
}

export const workNew = work(
  "work new",
  WORK_NEW_OPTIONS,
  async (context, values, [id]) => {
    const item = resolveItem(context.git, context.apps, context.cwd, id!);
    const aiReview = text(values, "ai-review");
    const approved = text(values, "approved");
    const created = await createWork(context, item, {
      ...(aiReview === undefined ? {} : { aiReview }),
      ...(approved === undefined ? {} : { approved }),
      owner: ownerOf(item.app, text(values, "crew")),
      scope: required(values, "scope"),
      title: required(values, "title"),
    });
    return withSync(context, item, created);
  },
  1,
  (result) => syncOutcome(result),
);

export const workTake = transition("work take", WORK_TAKE_OPTIONS, (context, values, item) => {
  const parent = text(values, "parent");
  const session = text(values, "session");
  return takeFile(context, item, {
    ...(parent === undefined ? {} : { parent }),
    reassign: values.reassign === true,
    ...(session === undefined ? {} : { session }),
  });
});

export const workDrop = transition("work drop", WORK_ITEM_OPTIONS, (context, _values, item) =>
  dropFile(context, item),
);

export const workFile = verb("work file", WORK_ITEM_OPTIONS, async (context, _values, item) => {
  const { workFile } = await showFile(context, item);
  if (workFile === null) {
    throw new StoreError("work-file-missing");
  }
  return `${workFile.path}\n`;
});

export const workBlock = transition("work block", WORK_BLOCK_OPTIONS, (context, values, item) => {
  const owner = text(values, "owner");
  const written = blockFile(context, item, {
    reason: required(values, "reason"),
    ...(owner === undefined ? {} : { owner }),
  });
  return wakeWorkNotice(context, written);
});

export const workUnblock = transition("work unblock", WORK_ITEM_OPTIONS, (context, _values, item) =>
  unblockFile(context, item),
);

/** `--evidence REF ...`: one or more references to the checks that passed. */
function evidenceRefs(values: Values): string[] {
  const refs = (values.evidence as string[] | undefined) ?? [];
  if (refs.length === 0) {
    throw new Usage("--evidence is required", { kind: "missing", name: "evidence" });
  }
  return refs;
}

export const workReady = transition("work ready", WORK_READY_OPTIONS, (context, values, item) =>
  wakeWorkNotice(
    context,
    readyFile(context, item, {
      evidence: evidenceRefs(values),
      summary: required(values, "summary"),
    }),
  ),
);

export const workReview = verb(
  "work review",
  WORK_ITEM_OPTIONS,
  (context, _values, item) => {
    const result = runAiReview(workReviewSettings(context, item));
    return {
      ...result,
      next: aiReviewSucceeded(result)
        ? `work ready ${item.app.id}:${item.id} --summary TEXT --evidence REF`
        : null,
    };
  },
  1,
  (result) => {
    const { reports, status } = result as {
      status: string;
      reports?: readonly { name: string; error?: string; reason?: string }[];
    };
    if (aiReviewSucceeded({ status })) {
      return undefined;
    }
    // A provider failure is transient; findings and needs-decision are problems the result reports.
    if (status === "provider-failure") {
      const failed = reports?.find((report) => report.error !== undefined);
      return failed === undefined
        ? new StoreError("ai-review-provider-failure")
        : new ReasonedStoreError(
            "ai-review-provider-failure",
            reasonLine(
              [failed.name, failed.error, failed.reason].filter((part) => part).join(": "),
            ),
          );
    }
    return "problems";
  },
);

export const workClose = transition(
  "work close",
  WORK_CLOSE_OPTIONS,
  (context, values, item) => {
    // `--ci-timeout DURATION`: how long to wait for CI in seconds, 0 to read it once.
    const seconds =
      duration(values, "ci-timeout", CI_TIMEOUT_SECONDS * 1000, CI_TIMEOUT_MAX_SECONDS * 1000) /
      1000;
    return closeFile(context, item, (sha) => defaultBranchCi(context, item.app, sha, seconds));
  },
  // CI runs that failed or still run leave the item open: problems, not a refusal.
  (result) => {
    const { ci } = result as { ci?: { state: string } };
    return ci !== undefined && ci.state !== "passed" ? "problems" : undefined;
  },
);

export const workShow = verb("work show", WORK_ITEM_OPTIONS, (context, _values, item) =>
  showFile(context, item),
);

export const workHistory = verb("work history", WORK_ITEM_OPTIONS, (context, _values, item) =>
  workHistoryOf(context, item),
);

interface Listed {
  readonly app: string;
  readonly id: string;
  readonly title: string | null;
  readonly owner: string | null;
  /** The work file's status advanced by the store record. */
  readonly milestone: string;
  readonly blocked: boolean;
  /** When a closed item closed; null for open items and unknown times. */
  readonly closedAt: string | null;
  /** The released commit of a done item; null otherwise. */
  readonly commit: string | null;
  readonly closed: boolean;
  readonly userOriginated: boolean;
  readonly assignee: string | null;
  readonly started: boolean;
}

function listed(context: WorkContext): {
  readonly items: Listed[];
  readonly inventory: WorkInventory;
  readonly complete: boolean;
  /** The error that made the store unavailable, if one did. */
  readonly failure: unknown;
} {
  const inventory = collectInventory({ git: context.git, io: context }, context.layout.root);
  const failure: unknown = inventory[statusStoreFailure];
  return {
    complete: !incomplete(inventory) && failure === undefined,
    failure,
    inventory,
    items: inventory.items
      .map((item) => ({ ...item, closed: CLOSED.has(item.milestone) }))
      .sort((a, b) => (a.app < b.app ? -1 : a.app > b.app ? 1 : 0) || (a.id < b.id ? -1 : 1)),
  };
}

/**
 * The `--state closed` selection: the closed items, newest first. With `since`, only those whose
 * recorded close is at or after it.
 */
function closedSince(items: readonly Listed[], since: string | null, audit: boolean): Listed[] {
  const from = since === null ? null : Date.parse(since);
  const time = (at: string | null) => (at === null ? Number.NEGATIVE_INFINITY : Date.parse(at));
  return items
    .filter(
      (item) =>
        item.closed &&
        (from === null || time(item.closedAt) >= from) &&
        (!audit || item.userOriginated),
    )
    .sort((left, right) => time(right.closedAt) - time(left.closedAt));
}

/** Whether each session that has an item runs, by name; a session that left does not. */
async function assigneesRunning(
  context: WorkContext,
  items: readonly Listed[],
): Promise<Map<string, boolean | null>> {
  const names = new Set(items.flatMap(({ assignee }) => (assignee === null ? [] : [assignee])));
  if (names.size === 0) {
    return new Map();
  }
  const sessions = readRegistry(context.layout).sessions.filter(({ name }) => names.has(name));
  return runningSessions(context, sessions);
}

/**
 * The listed fields of an item, with whether its assignee runs: `closed` and `userOriginated`
 * serve the selection only.
 */
function shown(running: ReadonlyMap<string, boolean | null>) {
  return (item: Listed) => {
    const { app, assignee, blocked, closedAt, commit, id, milestone, owner, started, title } = item;
    return {
      app,
      assignee:
        assignee === null
          ? null
          : { running: running.has(assignee) ? running.get(assignee)! : false, session: assignee },
      blocked,
      closedAt,
      commit,
      id,
      milestone,
      owner,
      started,
      title,
    };
  };
}

/**
 * `work list [--state open]`: the open items, or with TEXT every item whose ID or title matches
 * it, with its milestone.
 * `work list --state closed [--since T] [--audit]`: the items closed at or after T, or ever,
 * newest first; `--audit` keeps the user-originated ones.
 */
export const workList = work(
  "work list",
  WORK_LIST_OPTIONS,
  async (context, values, positionals) => {
    const query = positionals[0] ?? null;
    const since = text(values, "since");
    const audit = values.audit === true;
    const state = text(values, "state");
    if (state !== undefined && state !== "open" && state !== "closed") {
      throw new Usage("--state must be open or closed");
    }
    const closed = state === "closed";
    if (closed ? query !== null : since !== undefined || audit) {
      throw new Usage("--state closed takes no TEXT; --since and --audit need --state closed");
    }
    if (state === "open" && query !== null) {
      throw new Usage("TEXT matches items in every state: omit --state");
    }
    const from = since === undefined ? null : isoInstant(since);
    const { complete, failure, inventory, items } = listed(context);
    const common = {
      apps: inventory.apps,
      complete,
      schema: 1,
      store:
        failure === undefined || inventory.store.status === "unavailable"
          ? inventory.store
          : { reason: storeUnavailableReason(failure), status: "unavailable" },
      ...(failure === undefined ? {} : { [statusStoreFailure]: failure }),
    };
    const selected = closed
      ? closedSince(items, from, audit)
      : query === null
        ? items.filter((item) => !item.closed)
        : null;
    const found = selected === null ? findNamedWork(query!, items, complete) : null;
    const show = shown(await assigneesRunning(context, selected ?? found!.matches));
    if (closed) {
      return {
        ...common,
        audit,
        items: selected!.map(show),
        since: from,
        status: complete ? "listed" : "unavailable",
      };
    }
    if (found === null) {
      return {
        ...common,
        items: selected!.map(show),
        match: null,
        query,
        status: complete ? "listed" : "unavailable",
      };
    }
    return {
      ...common,
      items: found.matches.map(show),
      match: found.match,
      query,
      status: found.status,
    };
  },
  "optional",
  (result) => (result.complete ? undefined : incompleteFailure(result[statusStoreFailure])),
  (result) => workListText(result),
);

/** The `work list --format text` report: one line per item, then what could not be read. */
function workListText(result: {
  readonly complete: boolean;
  readonly items: readonly ReturnType<ReturnType<typeof shown>>[];
}): string {
  const lines = result.items.map(({ app, assignee, blocked, id, milestone, title }) => {
    const holder =
      assignee === null
        ? ""
        : `, ${assignee.session}${assignee.running === false ? " (stopped)" : ""}`;
    return `- ${app}:${id} ${milestone}${blocked ? ", blocked" : ""}${holder}: ${title}`;
  });
  return [
    `# Work items (${result.items.length})`,
    "",
    ...(lines.length === 0 ? ["None."] : lines),
    ...(result.complete ? [] : ["", "Incomplete: some apps or the store could not be read."]),
    "",
  ].join("\n");
}
