// The `work` family. An item is described by its work file on the app's default branch, which
// `work new` writes. Each verb names the item as `APP:ID`, or as `ID` in the app holding the
// working directory (or the only app).
import { parseAddress } from "../core/address.ts";
import type { Handler, Io, Rendered } from "../core/cli/io.ts";
import type { Options } from "../core/cli/usage.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { findNamedWork } from "../core/discovery.ts";
import { localGit } from "../core/git.ts";
import { WORK_ID } from "../core/ids.ts";
import { readRegistry } from "../registry/store.ts";
import {
  CLOSED,
  collectInventory,
  incomplete,
  type InventoryItem,
  inventoryStoreFailure,
  type WorkInventory,
} from "../status/inventory.ts";
import { journalRenames } from "../store/context.ts";
import { namedStates, type RunState, shownRunning } from "../store/sessions/running.ts";
import { ensure, ReasonedStoreError, reasonLine, StoreError } from "../store/types.ts";
import { aiReviewSucceeded, runAiReview } from "../work/aiReview.ts";
import { type App, appAt, isWorkRef, type ItemRef, listApps, resolveItem } from "../work/apps.ts";
import { CI_TIMEOUT_MAX_SECONDS, CI_TIMEOUT_SECONDS, defaultBranchCi } from "../work/ci.ts";
import type { WorkContext } from "../work/context.ts";
import { syncAfter, syncNeedsHandling, type SyncNote } from "../work/journalSync.ts";
import {
  workBlock as blockFile,
  workClose as closeFile,
  workDrop as dropFile,
  workFileMissing,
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
  wellFormed,
} from "./args.ts";
import {
  blockText,
  closeText,
  dropText,
  historyText,
  listText,
  newText,
  otherApps,
  readyText,
  reviewText,
  showText,
  takeText,
  unblockText,
} from "./workText.ts";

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
export const WORK_SYNC_OPTIONS = { resolve: { multiple: true, type: "string" } } as const;
export const WORK_LIST_OPTIONS = {
  all: { type: "boolean" },
  audit: { type: "boolean" },
  since: { type: "string" },
  state: { type: "string" },
} as const;

export function workContext(io: Io, root: string): WorkContext {
  const git = localGit(io.env);
  const layout = loadLayout(root);
  return {
    apps: listApps(git, layout, journalRenames(layout)),
    clock: systemClock,
    cwd: io.cwd,
    ...(io.entry === undefined ? {} : { entry: io.entry }),
    env: io.env,
    git,
    layout,
  };
}

const work = verbFamily(workContext);

/** A work reference given as `what`, well formed: a malformed one is a usage error. */
function workRef(what: string, value: string): string {
  return wellFormed(what, value, isWorkRef, "[APP:]ID, such as ck-0001");
}

/** A verb over the work-file item its one positional names. */
function verb<Result>(
  command: string,
  options: Options,
  action: (context: WorkContext, values: Values, item: ItemRef) => Result | Promise<Result>,
  render: (result: Result) => string | Rendered,
  outcome?: (result: Result) => Outcome,
) {
  return work(
    command,
    options,
    async (context, values, [id]): Promise<Result> =>
      action(
        context,
        values,
        resolveItem(context.git, context.apps, context.cwd, workRef("WORK", id!)),
      ),
    render as (result: unknown) => string | Rendered,
    ["WORK"],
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
  render: (result: Result & Synced) => string | Rendered,
  outcome?: (result: Result) => Outcome,
) {
  return verb<Result & Synced>(
    command,
    options,
    async (context, values, item) => withSync(context, item, await action(context, values, item)),
    render,
    (result) => syncOutcome(result, outcome),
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
 * The owner address, `APP/CREW` or `APP` for the app's default crew, resolved to a crew key of the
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
    const newId = wellFormed(
      "WORK",
      id!,
      (value) => isWorkRef(value) && WORK_ID.test(value.slice(value.indexOf(":") + 1)),
      "[APP:]PREFIX-NNNN: a prefix, a dash and four or more digits, such as ck-0001",
    );
    const item = resolveItem(context.git, context.apps, context.cwd, newId);
    const review = text(values, "ai-review");
    const aiReview =
      review === undefined
        ? undefined
        : (wellFormed("--ai-review", review, /^(required|off)$/, "required or off") as
            "required" | "off");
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
  newText,
  ["WORK"],
  (result) => syncOutcome(result),
);

export const workTake = transition(
  "work take",
  WORK_TAKE_OPTIONS,
  (context, values, item) => {
    const parent = text(values, "parent");
    const session = text(values, "session");
    return takeFile(context, item, {
      ...(parent === undefined ? {} : { parent: workRef("--parent", parent) }),
      reassign: values.reassign === true,
      ...(session === undefined ? {} : { session }),
    });
  },
  takeText,
);

export const workDrop = transition(
  "work drop",
  {},
  (context, _values, item) => dropFile(context, item),
  dropText,
);

const filePath = verb(
  "work file",
  {},
  async (context, _values, item) => {
    const { workFile } = await showFile(context, item);
    if (workFile === null) {
      throw workFileMissing(context.git, item.app, item.id);
    }
    return workFile.path;
  },
  (path) => `${path}\n`,
);

/** `work file` prints the path alone in every format. */
export const workFile: Handler = (io, root, args) =>
  filePath({ ...io, format: "text" }, root, args);

export const workBlock = transition(
  "work block",
  WORK_BLOCK_OPTIONS,
  (context, values, item) => {
    const owner = text(values, "owner");
    return blockFile(context, item, {
      reason: required(values, "reason"),
      ...(owner === undefined ? {} : { owner }),
    });
  },
  blockText,
);

export const workUnblock = transition(
  "work unblock",
  {},
  (context, _values, item) => unblockFile(context, item),
  unblockText,
);

/** `--evidence REF ...`: one or more references to the checks that passed. */
function evidenceRefs(values: Values): string[] {
  const refs = (values.evidence as string[] | undefined) ?? [];
  if (refs.length === 0) {
    throw new Usage("--evidence is required");
  }
  return refs;
}

export const workReady = transition(
  "work ready",
  WORK_READY_OPTIONS,
  (context, values, item) =>
    readyFile(context, item, {
      evidence: evidenceRefs(values),
      summary: required(values, "summary"),
    }),
  readyText,
);

export const workReview = verb(
  "work review",
  {},
  (context, _values, item) => {
    const result = runAiReview(workReviewSettings(context, item));
    return {
      ...result,
      next: aiReviewSucceeded(result)
        ? `work ready ${item.app.id}:${item.id} --summary TEXT --evidence REF`
        : null,
    };
  },
  reviewText,
  (result) => {
    if (aiReviewSucceeded(result)) {
      return undefined;
    }
    // A provider failure is transient; findings and needs-decision are problems the result reports.
    if (result.status === "provider-failure") {
      const failed = result.reports.find((report) => "error" in report);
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
    // `--ci-timeout DURATION`: how long to wait for CI, 0 to read it once.
    const seconds =
      duration(values, "ci-timeout", CI_TIMEOUT_SECONDS * 1000, CI_TIMEOUT_MAX_SECONDS * 1000) /
      1000;
    return closeFile(context, item, (sha) => defaultBranchCi(context, item.app, sha, seconds));
  },
  closeText,
  // CI runs that failed or still run leave the item open: problems, not a refusal.
  (result) => ("ci" in result ? "problems" : undefined),
);

export const workShow = verb(
  "work show",
  {},
  (context, _values, item) => showFile(context, item),
  showText,
);

export const workHistory = verb(
  "work history",
  {},
  (context, _values, item) => workHistoryOf(context, item),
  historyText,
);

interface Listed extends InventoryItem {
  readonly closed: boolean;
}

/** The items of every app, or of `only`. */
function listed(
  context: WorkContext,
  only: App | undefined,
): {
  readonly items: Listed[];
  readonly inventory: Pick<WorkInventory, "apps" | "store">;
  readonly complete: boolean;
  /** The error that made the store unavailable, if one did. */
  readonly failure: unknown;
} {
  const all = collectInventory(context.git, context.layout.root);
  const of = ({ app }: { readonly app: string }) => only === undefined || app === only.id;
  const inventory = { apps: all.apps.filter(of), store: all.store };
  const failure: unknown = all[inventoryStoreFailure];
  return {
    complete: !incomplete(inventory) && failure === undefined,
    failure,
    inventory,
    items: all.items
      .filter(of)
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
function assigneesRunning(
  context: WorkContext,
  items: readonly Listed[],
): Promise<(name: string) => RunState> {
  const names = items.flatMap(({ assignee }) => (assignee === null ? [] : [assignee]));
  return namedStates(context, readRegistry(context.layout), names);
}

/**
 * The listed fields of an item, with whether its assignee runs: `closed` and `userOriginated`
 * serve the selection only.
 */
function shown(running: (name: string) => RunState) {
  return (item: Listed) => {
    const { app, assignee, blocked, closedAt, commit, id, milestone, owner, started, title } = item;
    return {
      app,
      assignee:
        assignee === null ? null : { running: shownRunning(running(assignee)), session: assignee },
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
 * Each lists the app that holds the working directory, or every app with `--all` or outside one.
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
    const only = values.all === true ? undefined : appAt(context.git, context.apps, context.cwd);
    const { complete, failure, inventory, items } = listed(context, only);
    const common = {
      apps: inventory.apps,
      complete,
      [otherApps]: only !== undefined && context.apps.length > 1,
      schema: 1,
      store: inventory.store,
      ...(failure === undefined ? {} : { [inventoryStoreFailure]: failure }),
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
  listText,
  ["[TEXT]"],
  (result) => (result.complete ? undefined : incompleteFailure(result[inventoryStoreFailure])),
);
