// The `work` family. An item is described by its work file on the app's default branch, which
// `work new` writes. A proposal recorded in the store before Coordination Kit 21 is history: `work
// show` and `work list` read it and every other verb refuses it with `work-proposal-retired`. Each
// verb names the item as `APP:ID`, or as `ID` in the app holding the working directory (or the only
// app).
import { parseAddress } from "../core/address.ts";
import type { Io } from "../core/cli/io.ts";
import type { Options } from "../core/cli/usage.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { findNamedWork } from "../core/discovery.ts";
import { type GitRunner, localGit } from "../core/git.ts";
import {
  CLOSED,
  collectInventory,
  incomplete,
  statusStoreFailure,
  type WorkInventory,
} from "../status/collect.ts";
import { storeUnavailableReason } from "../status/sources.ts";
import { journalRenames, withStore } from "../store/context.ts";
import { isClosedProjectTask } from "../store/projects/tasks.ts";
import { ensure, ReasonedStoreError, reasonLine, StoreError } from "../store/types.ts";
import { aiReviewSucceeded, runAiReview } from "../work/aiReview.ts";
import { type App, type ItemRef, listApps, resolveItem } from "../work/apps.ts";
import { CI_TIMEOUT_MAX_SECONDS, CI_TIMEOUT_SECONDS, defaultBranchCi } from "../work/ci.ts";
import type { WorkContext } from "../work/context.ts";
import { syncAfter, syncNeedsHandling, type SyncNote } from "../work/journalSync.ts";
import {
  wakeWorkNotice,
  workBlock as blockFile,
  workCancel as cancelFile,
  workHistoryOf,
  workReady as readyFile,
  workReviewSettings,
  workShow as showFile,
  workStart as startFile,
  workUnblock as unblockFile,
  workVerify as verifyFile,
} from "../work/live.ts";
import { workNew as createWork } from "../work/new.ts";
import {
  activeProposal,
  listProposals,
  replacedProposal,
  retiredProposal,
  storedProposal,
} from "../work/proposals.ts";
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
  design: { type: "string" },
  owner: { type: "string" },
  scope: { type: "string" },
  title: { type: "string" },
} as const;
export const WORK_START_OPTIONS = {
  dispatch: { type: "string" },
  parent: { type: "string" },
} as const;
export const WORK_BLOCK_OPTIONS = {
  owner: { type: "string" },
  reason: { type: "string" },
} as const;
export const WORK_READY_OPTIONS = {
  evidence: { multiple: true, type: "string" },
  summary: { type: "string" },
} as const;
export const WORK_VERIFY_OPTIONS = { "ci-timeout": { type: "string" } } as const;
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
    env: io.env,
    git,
    layout,
  };
}

const work = verbFamily(workContext);

type Kind = "proposed" | "file";

/**
 * A verb over a work-file item; `positionals` counts the item ID and any arguments after it. A
 * proposal that its work file did not replace refuses it with `work-proposal-retired`.
 */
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
      if ((await activeProposal(context, item)) !== null) {
        throw retiredProposal();
      }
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
 * The owner address, `APP/ROLE` or `APP` of a single-role app, resolved to a role key of the
 * item's app; without one, the app's default role.
 */
function ownerOf(app: App, value: string | undefined): string {
  if (value === undefined) {
    return app.defaultRole;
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
    const design = text(values, "design");
    const created = await createWork(context, item, {
      ...(aiReview === undefined ? {} : { aiReview }),
      ...(approved === undefined ? {} : { approved }),
      ...(design === undefined ? {} : { design }),
      owner: ownerOf(item.app, text(values, "owner")),
      scope: required(values, "scope"),
      title: required(values, "title"),
    });
    return withSync(context, item, created);
  },
  1,
  (result) => syncOutcome(result),
);

export const workStart = transition("work start", WORK_START_OPTIONS, (context, values, item) => {
  const parent = text(values, "parent");
  const dispatch = text(values, "dispatch");
  return startFile(context, item, {
    ...(dispatch === undefined ? {} : { dispatch }),
    ...(parent === undefined ? {} : { parent }),
  });
});

export const workFile = verb("work file", WORK_ITEM_OPTIONS, (context, _values, item) => {
  const { workFile } = showFile(context, item);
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

export const workAiReview = verb(
  "work ai-review",
  WORK_ITEM_OPTIONS,
  (context, _values, item) => runAiReview(workReviewSettings(context, item)),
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

export const workVerify = transition(
  "work verify",
  WORK_VERIFY_OPTIONS,
  (context, values, item) => {
    // `--ci-timeout DURATION`: how long to wait for CI in seconds, 0 to read it once.
    const seconds =
      duration(values, "ci-timeout", CI_TIMEOUT_SECONDS * 1000, CI_TIMEOUT_MAX_SECONDS * 1000) /
      1000;
    return verifyFile(context, item, (sha) => defaultBranchCi(context, item.app, sha, seconds));
  },
  // CI runs that failed or still run leave the item open: problems, not a refusal.
  (result) => {
    const { ci } = result as { ci?: { state: string } };
    return ci !== undefined && ci.state !== "passed" ? "problems" : undefined;
  },
);

export const workCancel = transition("work cancel", WORK_ITEM_OPTIONS, (context, _values, item) =>
  cancelFile(context, item),
);

/** `work show`: the item, or a proposal's record as history; a replaced one's stays as `proposal`. */
export const workShow = work(
  "work show",
  WORK_ITEM_OPTIONS,
  async (context, _values, [id]) => {
    const item = resolveItem(context.git, context.apps, context.cwd, id!);
    const proposal = await withStore(context, (store) => storedProposal(context, store, item), {
      createMissing: false,
    });
    if (proposal !== null && !replacedProposal(context, item, proposal)) {
      return { app: item.app.id, id: item.id, kind: "proposed", proposal, schema: 1 };
    }
    return { kind: "file", ...showFile(context, item), ...(proposal === null ? {} : { proposal }) };
  },
  1,
);

export const workHistory = verb("work history", WORK_ITEM_OPTIONS, (context, _values, item) =>
  workHistoryOf(context, item),
);

interface Listed {
  readonly app: string;
  readonly id: string;
  readonly kind: Kind;
  readonly title: string | null;
  readonly owner: string | null;
  /** The work file's status advanced by the store record, or a proposal's recorded state. */
  readonly milestone: string;
  readonly blocked: boolean;
  /** When a closed item closed; null for open items and unknown times. */
  readonly closedAt: string | null;
  /** The released commit of a done item; null otherwise. */
  readonly commit: string | null;
  readonly closed: boolean;
  readonly userOriginated: boolean;
}

async function listed(context: WorkContext): Promise<{
  readonly items: Listed[];
  readonly inventory: WorkInventory;
  readonly complete: boolean;
  /** The error that made the store unavailable, if one did. */
  readonly failure: unknown;
}> {
  const inventory = collectInventory({ git: context.git, io: context }, context.layout.root);
  const items = new Map<string, Listed>();
  for (const item of inventory.items) {
    items.set(`${item.app}:${item.id}`, {
      ...item,
      closed: CLOSED.has(item.milestone),
      kind: "file",
    });
  }
  let failure: unknown = inventory[statusStoreFailure];
  try {
    await withStore(
      context,
      (store) => {
        for (const task of listProposals(context, store)) {
          if (task.appId !== null) {
            items.set(`${task.appId}:${task.id}`, {
              app: task.appId,
              blocked: false,
              closed: isClosedProjectTask(task.state),
              closedAt: isClosedProjectTask(task.state) ? (task.closure?.at ?? null) : null,
              commit: null,
              id: task.id,
              kind: "proposed",
              milestone: task.state,
              owner: task.owner,
              title: task.title,
              // Only work files record who asked for the work.
              userOriginated: false,
            });
          }
        }
      },
      { createMissing: false },
    );
  } catch (error) {
    failure ??= error;
  }
  return {
    complete: !incomplete(inventory) && failure === undefined,
    failure,
    inventory,
    items: [...items.values()].sort(
      (a, b) => (a.app < b.app ? -1 : a.app > b.app ? 1 : 0) || (a.id < b.id ? -1 : 1),
    ),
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

/** The listed fields of an item: `closed` and `userOriginated` serve the selection only. */
function shown(item: Listed): Omit<Listed, "closed" | "userOriginated"> {
  const { app, blocked, closedAt, commit, id, kind, milestone, owner, title } = item;
  return { app, blocked, closedAt, commit, id, kind, milestone, owner, title };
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
    const { complete, failure, inventory, items } = await listed(context);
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
    if (closed) {
      return {
        ...common,
        audit,
        items: closedSince(items, from, audit).map(shown),
        since: from,
        status: complete ? "listed" : "unavailable",
      };
    }
    if (query === null) {
      return {
        ...common,
        items: items.filter((item) => !item.closed).map(shown),
        match: null,
        query,
        status: complete ? "listed" : "unavailable",
      };
    }
    const found = findNamedWork(query, items, complete);
    return {
      ...common,
      items: found.matches.map(shown),
      match: found.match,
      query,
      status: found.status,
    };
  },
  "optional",
  (result) => (result.complete ? undefined : incompleteFailure(result[statusStoreFailure])),
);
