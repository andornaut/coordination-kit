// The `work` family. An item is described by its work file on the project's default branch, which
// `work new` writes. Each verb names the item as `PROJECT:ID`, or as `ID` in the project holding
// the working directory (or the only project).
import { hostname } from "node:os";

import { slugProblem } from "../core/address.ts";
import type { Io, Rendered } from "../core/cli/io.ts";
import type { Options } from "../core/cli/usage.ts";
import { isLine, MAX_TEXT } from "../core/limits.ts";
import { readRegistry } from "../registry/store.ts";
import { findNamedWork } from "../status/discovery.ts";
import {
  CLOSED,
  collectInventory,
  incomplete,
  type InventoryItem,
  inventoryStoreFailure,
  type WorkInventory,
} from "../status/inventory.ts";
import { namedStates, type RunState, shownRunning } from "../store/sessions/running.ts";
import { ensure } from "../store/types.ts";
import { type Author, gitAuthor } from "../store/work-records/author.ts";
import { CI_TIMEOUT_MAX_SECONDS, CI_TIMEOUT_SECONDS, defaultBranchCi } from "../work/ci.ts";
import type { WorkContext } from "../work/context.ts";
import {
  type Pulled,
  sharesWork,
  syncAfter,
  syncNeedsHandling,
  type SyncNote,
} from "../work/journalSync.ts";
import {
  pulledJournal,
  workBlock as blockFile,
  workClose as closeFile,
  workDrop as dropFile,
  workHistoryOf,
  workReview as reviewFile,
  workShow as showFile,
  workTake as takeFile,
  workUnblock as unblockFile,
} from "../work/live.ts";
import { workNew as createWork } from "../work/new.ts";
import { otherStarter } from "../work/otherStart.ts";
import {
  isWorkRef,
  type ItemRef,
  type Project,
  projectAt,
  resolveItem,
  selectProject,
} from "../work/projects.ts";
import { roleAddress } from "../workfiles/owner.ts";
import {
  duration,
  fieldText,
  harnessName,
  incompleteFailure,
  isoInstant,
  type Outcome,
  required,
  text,
  Usage,
  type Values,
  verbFamily,
  wellFormed,
} from "./args.ts";
import { endingItems } from "./launch/itemEnd.ts";
import type { SessionLookup } from "./sessionLookup.ts";
import { workContext, workRef } from "./workContext.ts";
import {
  blockText,
  checkout,
  closeText,
  dropText,
  historyText,
  listText,
  newText,
  onlyProject,
  reviewText,
  showText,
  starter,
  takeText,
  unblockText,
} from "./workText.ts";

export const WORK_NEW_OPTIONS = {
  approved: { type: "string" },
  plan: { type: "boolean" },
  pr: { type: "boolean" },
  review: { type: "boolean" },
  role: { type: "string" },
  scope: { type: "string" },
  "scope-file": { type: "string" },
  title: { type: "string" },
} as const;
export const WORK_TAKE_OPTIONS = {
  harness: { type: "string" },
  parent: { type: "string" },
  reassign: { type: "boolean" },
} as const;
export const WORK_BLOCK_OPTIONS = {
  owner: { type: "string" },
  reason: { type: "string" },
} as const;
export const WORK_CLOSE_OPTIONS = {
  "ci-timeout": { type: "string" },
  unreviewed: { type: "string" },
} as const;
export const WORK_SYNC_OPTIONS = { resolve: { multiple: true, type: "string" } } as const;
export const WORK_LIST_OPTIONS = {
  all: { type: "boolean" },
  since: { type: "string" },
  state: { type: "string" },
} as const;

const work = verbFamily((io, root) => ({ ...workContext(io, root), io }));

/** The context of a verb, and where its warnings go. */
type VerbContext = WorkContext & { readonly io: Io };

const WORK_NEW_FORM =
  "[PROJECT:]PREFIX-NNNN: a prefix, a dash and four or more digits, such as ck-0001";

/** A verb over the work-file item its one positional names. */
function verb<Result>(
  command: string,
  options: Options,
  action: (context: VerbContext, values: Values, item: ItemRef) => Result | Promise<Result>,
  render: (result: Result, find: SessionLookup) => string | Rendered,
  outcome?: (result: Result) => Outcome,
) {
  return work(
    command,
    options,
    async (context, values, [id]): Promise<Result> =>
      action(
        context,
        values,
        resolveItem(context.git, context.projects, context.cwd, workRef("WORK", id!)),
      ),
    render as (result: unknown, find: SessionLookup) => string | Rendered,
    ["WORK"],
    outcome,
  );
}

/**
 * A state change on a work-file item: `action` records it, then the project's work sync runs when
 * the project enables `workSync`. The output adds `sync`, null when disabled. A sync that needs
 * handling exits 1 after the output; a transient failure leaves the change to the next sync and
 * exits as `outcome` says. Then the one-off sessions whose work is finished end.
 */
function transition<Result extends object>(
  command: string,
  options: Options,
  action: (context: WorkContext, values: Values, item: ItemRef) => Result | Promise<Result>,
  render: (result: Result & Synced, find: SessionLookup) => string | Rendered,
  outcome?: (result: Result) => Outcome,
) {
  return verb<Result & Synced>(
    command,
    options,
    async (context, values, item) =>
      endingItems(context.io, context, {}, async () =>
        withSync(context, item.project, await action(context, values, item)),
      ),
    render,
    (result) => syncOutcome(result, outcome),
  );
}

interface Synced {
  readonly sync: SyncNote | null;
}

/** Add the sync after a transition, which goes on from the journal that `work take` pulled. */
async function withSync<Result extends object>(
  context: WorkContext,
  project: Project,
  result: Result,
): Promise<Result & Synced> {
  const pulled = (result as { readonly [pulledJournal]?: Pulled | null })[pulledJournal];
  return { ...result, sync: await syncAfter(context, project, pulled) };
}

function syncOutcome<Result extends Synced>(
  result: Result,
  outcome?: (result: Result) => Outcome,
): Outcome {
  return outcome?.(result) ?? (syncNeedsHandling(result.sync) ? "problems" : undefined);
}

/**
 * The address of the role `value` of the item's project; without one, the project's default role.
 */
function ownerOf(project: Project, value: string | undefined): string {
  if (value === undefined) {
    return project.defaultRole;
  }
  const problem = slugProblem(value);
  if (problem !== null) {
    throw new Usage(`--role takes the name of a role: ${problem}`);
  }
  const owner = roleAddress(project, value);
  ensure(owner !== null, "project-owner-unconfigured");
  return owner;
}

/** The scope, which only a file can give with several lines. */
function scopeText(cwd: string, values: Values): string {
  const scope = fieldText(cwd, values, "scope");
  ensure(text(values, "scope") === undefined || isLine(scope, MAX_TEXT), "scope-invalid");
  return scope;
}

export const workNew = work(
  "work new",
  WORK_NEW_OPTIONS,
  async (context, values, [value]) => {
    // `PROJECT:` alone names the project and leaves the ID to the kit.
    const alone =
      value === undefined || (/^[^:]+:$/.test(value) && slugProblem(value.slice(0, -1)) === null);
    if (!alone) {
      wellFormed("WORK", value, isWorkRef, WORK_NEW_FORM);
    }
    const { cwd, git, projects } = context;
    const item = alone
      ? { id: undefined, project: selectProject(git, projects, cwd, value?.slice(0, -1)) }
      : resolveItem(git, projects, cwd, value);
    const approved = text(values, "approved");
    const input = {
      ...(approved === undefined ? {} : { approved }),
      owner: ownerOf(item.project, text(values, "role")),
      plan: values.plan === true,
      pr: values.pr === true,
      review: values.review === true,
      scope: scopeText(cwd, values),
      title: required(values, "title"),
    };
    return endingItems(context.io, context, {}, async () =>
      withSync(context, item.project, await createWork(hostname(), context, item, input)),
    );
  },
  newText,
  ["[WORK]"],
  (result) => syncOutcome(result),
);

export const workTake = transition(
  "work take",
  WORK_TAKE_OPTIONS,
  (context, values, item) => {
    const parent = text(values, "parent");
    const harness = text(values, "harness");
    return takeFile(context, item, {
      ...(harness === undefined ? {} : { harness: harnessName(harness) }),
      ...(parent === undefined ? {} : { parent: workRef("--parent", parent) }),
      reassign: values.reassign === true,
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

export const workReview = verb(
  "work review",
  {},
  (context, _values, item) => reviewFile(context, item),
  reviewText,
  ({ verdict }) => (verdict === "pass" ? undefined : "problems"),
);

export const workClose = transition(
  "work close",
  WORK_CLOSE_OPTIONS,
  (context, values, item) => {
    // `--ci-timeout DURATION`: how long to wait for CI, 0 to read it once.
    const seconds =
      duration(values, "ci-timeout", CI_TIMEOUT_SECONDS * 1000, CI_TIMEOUT_MAX_SECONDS * 1000) /
      1000;
    return closeFile(
      context,
      item,
      (sha) => defaultBranchCi(context, item.project, sha, seconds),
      text(values, "unreviewed"),
    );
  },
  closeText,
  // CI runs that failed or still run leave the item open: problems, not a refusal.
  (result) => ("ci" in result ? "problems" : undefined),
);

/** Who reads a project's work: its Git author, or undefined when it does not share its work. */
function viewer(context: WorkContext, project: Project | undefined): Author | undefined {
  return project?.checkout != null && sharesWork(context, project)
    ? gitAuthor(context.git, project.checkout)
    : undefined;
}

export const workShow = verb(
  "work show",
  {},
  async (context, _values, item) => {
    const shown = await showFile(context, item);
    return {
      ...shown,
      [checkout]: shown.workFile?.branch === item.project.branch ? item.project.checkout : null,
      [starter]: otherStarter(shown.record?.startedBy ?? null, viewer(context, item.project)),
    };
  },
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

/** The items of every project, or of `only`. */
function listed(
  context: WorkContext,
  only: Project | undefined,
): {
  readonly items: Listed[];
  readonly inventory: Pick<WorkInventory, "projects" | "store" | "warnings">;
  readonly complete: boolean;
  /** The error that made the store unavailable, if one did. */
  readonly failure: unknown;
} {
  const all = collectInventory(context.git, context.layout.root);
  const of = ({ project }: { readonly project: string }) =>
    only === undefined || project === only.id;
  const inventory = {
    projects: all.projects.filter(of),
    store: all.store,
    warnings: all.warnings.filter(
      ({ subject }) => only === undefined || subject?.startsWith(`${only.id}:`) === true,
    ),
  };
  const failure: unknown = all[inventoryStoreFailure];
  return {
    complete: !incomplete(inventory) && failure === undefined,
    failure,
    inventory,
    items: all.items.filter(of).map((item) => ({ ...item, closed: CLOSED.has(item.milestone) })),
  };
}

/**
 * The `--state closed` selection: the closed items, newest first. With `since`, only those whose
 * recorded close is at or after it.
 */
function closedSince(items: readonly Listed[], since: string | null): Listed[] {
  const from = since === null ? null : Date.parse(since);
  const time = (at: string | null) => (at === null ? Number.NEGATIVE_INFINITY : Date.parse(at));
  return items
    .filter((item) => item.closed && (from === null || time(item.closedAt) >= from))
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
 * The listed fields of an item, with whether its assignee runs, and for the text who else started
 * an open one: `closed` serves the selection only.
 */
function shown(
  context: WorkContext,
  listing: readonly Listed[],
  running: (name: string) => RunState,
) {
  const starters = listing.map(({ startedBy }) => startedBy);
  const viewers = new Map(
    [...new Set(listing.map(({ project }) => project))].map((name) => [
      name,
      viewer(
        context,
        context.projects.find(({ id }) => id === name),
      ),
    ]),
  );
  return (item: Listed) => {
    const { assignee, blocked, closedAt, commit, id, milestone, owner, project } = item;
    const { closed, plan, pr, review, started, startedBy, title } = item;
    return {
      assignee:
        assignee === null ? null : { running: shownRunning(running(assignee)), session: assignee },
      blocked,
      closedAt,
      commit,
      id,
      milestone,
      owner,
      plan,
      pr,
      project,
      review,
      started,
      startedBy,
      [starter]: closed ? null : otherStarter(startedBy, viewers.get(project), starters),
      title,
    };
  };
}

/**
 * `work list [--state open]`: the open items, or with TEXT every item whose ID or title matches it,
 * with its milestone. `work list --state closed [--since T]`: the items closed at or after T, or
 * ever, newest first. Each lists the project that holds the working directory, or every project
 * with `--all` or outside one.
 */
export const workList = work(
  "work list",
  WORK_LIST_OPTIONS,
  async (context, values, positionals) => {
    const query = positionals[0] ?? null;
    const since = text(values, "since");
    const state = text(values, "state");
    if (state !== undefined && state !== "open" && state !== "closed") {
      throw new Usage("--state must be open or closed");
    }
    const closed = state === "closed";
    if (closed ? query !== null : since !== undefined) {
      throw new Usage("--state closed takes no TEXT, and --since needs --state closed");
    }
    if (state === "open" && query !== null) {
      throw new Usage("TEXT matches items in every state: omit --state");
    }
    const from = since === undefined ? null : isoInstant(since);
    const only =
      values.all === true ? undefined : projectAt(context.git, context.projects, context.cwd);
    const { complete, failure, inventory, items } = listed(context, only);
    const common = {
      complete,
      [onlyProject]: only !== undefined && context.projects.length > 1 ? only.id : null,
      projects: inventory.projects,
      schema: 2,
      store: inventory.store,
      warnings: inventory.warnings,
      ...(failure === undefined ? {} : { [inventoryStoreFailure]: failure }),
    };
    const selected = closed
      ? closedSince(items, from)
      : query === null
        ? items.filter((item) => !item.closed)
        : null;
    const found = selected === null ? findNamedWork(query!, items, complete) : null;
    const listing = selected ?? found!.matches;
    const show = shown(context, listing, await assigneesRunning(context, listing));
    return {
      ...common,
      items: listing.map(show),
      ...(closed ? { since: from } : { match: found?.match ?? null, query }),
      status: found?.status ?? (complete ? "listed" : "unavailable"),
    };
  },
  listText,
  ["[TEXT]"],
  (result) => (result.complete ? undefined : incompleteFailure(result[inventoryStoreFailure])),
);
