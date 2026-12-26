// The `work` family. An item is described by its work file on the project's default branch, which
// `work new` writes. Each verb names the item as `PROJECT:ID`, or as `ID` in the project holding
// the working directory (or the only project).
import { hostname } from "node:os";

import { slugProblem } from "../core/address.ts";
import type { Handler, Io, Rendered } from "../core/cli/io.ts";
import type { Options } from "../core/cli/usage.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { localGit } from "../core/git.ts";
import { WORK_ID } from "../core/ids.ts";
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
import { journalRenames } from "../store/context.ts";
import { namedStates, type RunState, shownRunning } from "../store/sessions/running.ts";
import { ensure, ReasonedStoreError, reasonLine, StoreError } from "../store/types.ts";
import { aiReviewSucceeded, runAiReview } from "../work/aiReview.ts";
import { CI_TIMEOUT_MAX_SECONDS, CI_TIMEOUT_SECONDS, defaultBranchCi } from "../work/ci.ts";
import type { WorkContext } from "../work/context.ts";
import { syncAfter, syncNeedsHandling, type SyncNote } from "../work/journalSync.ts";
import {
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
import {
  isWorkRef,
  type ItemRef,
  listProjects,
  type Project,
  projectAt,
  resolveItem,
} from "../work/projects.ts";
import { REVIEW_INSTRUCTIONS } from "../work/reviewInstructions.ts";
import { roleAddress } from "../workfiles/owner.ts";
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
  otherProjects,
  readyText,
  reviewText,
  showText,
  takeText,
  unblockText,
} from "./workText.ts";

export const WORK_NEW_OPTIONS = {
  "ai-review": { type: "string" },
  approved: { type: "string" },
  role: { type: "string" },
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
export const WORK_REVIEW_OPTIONS = { instructions: { type: "boolean" } } as const;
export const WORK_READY_OPTIONS = {
  evidence: { multiple: true, type: "string" },
  summary: { type: "string" },
} as const;
export const WORK_CLOSE_OPTIONS = { "ci-timeout": { type: "string" } } as const;
export const WORK_SYNC_OPTIONS = { resolve: { multiple: true, type: "string" } } as const;
export const WORK_LIST_OPTIONS = {
  all: { type: "boolean" },
  since: { type: "string" },
  state: { type: "string" },
} as const;

export function workContext(io: Io, root: string): WorkContext {
  const git = localGit(io.env);
  const layout = loadLayout(root);
  return {
    clock: systemClock,
    cwd: io.cwd,
    projects: listProjects(git, layout, journalRenames(layout)),
    ...(io.entry === undefined ? {} : { entry: io.entry }),
    env: io.env,
    git,
    layout,
  };
}

const work = verbFamily(workContext);

/** A work reference given as `what`, well formed: a malformed one is a usage error. */
function workRef(what: string, value: string): string {
  return wellFormed(what, value, isWorkRef, "[PROJECT:]ID, such as ck-0001");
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
        resolveItem(context.git, context.projects, context.cwd, workRef("WORK", id!)),
      ),
    render as (result: unknown) => string | Rendered,
    ["WORK"],
    outcome,
  );
}

/**
 * A state change on a work-file item: `action` records it, then the project's work sync runs when
 * the project enables `workSync`. The output adds `sync`, null when disabled. A sync that needs
 * handling exits 1 after the output; a transient failure leaves the change to the next sync and
 * exits as `outcome` says.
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
  return { ...result, sync: await syncAfter(context, item.project) };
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
    throw new Usage(`--role takes the name of a role: ${JSON.stringify(value)} ${problem}`);
  }
  const owner = roleAddress(project, value);
  ensure(owner !== null, "project-owner-unconfigured");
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
      "[PROJECT:]PREFIX-NNNN: a prefix, a dash and four or more digits, such as ck-0001",
    );
    const item = resolveItem(context.git, context.projects, context.cwd, newId);
    const review = text(values, "ai-review");
    const aiReview =
      review === undefined
        ? undefined
        : (wellFormed("--ai-review", review, /^(required|off)$/, "required or off") as
            "required" | "off");
    const approved = text(values, "approved");
    const created = await createWork(hostname(), context, item, {
      ...(aiReview === undefined ? {} : { aiReview }),
      ...(approved === undefined ? {} : { approved }),
      owner: ownerOf(item.project, text(values, "role")),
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

const reviewItem = verb(
  "work review",
  {},
  (context, _values, item) => {
    const result = runAiReview(workReviewSettings(context, item));
    return {
      ...result,
      next: aiReviewSucceeded(result)
        ? `work ready ${item.project.id}:${item.id} --summary TEXT --evidence REF`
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

/** `work review --instructions` reads nothing else, so an agent can use them for any review. */
const reviewInstructions = verbFamily(() => null)(
  "work review",
  WORK_REVIEW_OPTIONS,
  () => ({ instructions: REVIEW_INSTRUCTIONS, schema: 1 }),
  ({ instructions }) => instructions,
);

export const workReview: Handler = (io, root, args) =>
  (args.includes("--instructions") ? reviewInstructions : reviewItem)(io, root, args);

export const workClose = transition(
  "work close",
  WORK_CLOSE_OPTIONS,
  (context, values, item) => {
    // `--ci-timeout DURATION`: how long to wait for CI, 0 to read it once.
    const seconds =
      duration(values, "ci-timeout", CI_TIMEOUT_SECONDS * 1000, CI_TIMEOUT_MAX_SECONDS * 1000) /
      1000;
    return closeFile(context, item, (sha) => defaultBranchCi(context, item.project, sha, seconds));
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

/** The items of every project, or of `only`. */
function listed(
  context: WorkContext,
  only: Project | undefined,
): {
  readonly items: Listed[];
  readonly inventory: Pick<WorkInventory, "projects" | "store">;
  readonly complete: boolean;
  /** The error that made the store unavailable, if one did. */
  readonly failure: unknown;
} {
  const all = collectInventory(context.git, context.layout.root);
  const of = ({ project }: { readonly project: string }) =>
    only === undefined || project === only.id;
  const inventory = { projects: all.projects.filter(of), store: all.store };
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
 * The listed fields of an item, with whether its assignee runs: `closed` serves the selection only.
 */
function shown(running: (name: string) => RunState) {
  return (item: Listed) => {
    const { assignee, blocked, closedAt, commit, id, milestone, owner, project, started, title } =
      item;
    return {
      assignee:
        assignee === null ? null : { running: shownRunning(running(assignee)), session: assignee },
      blocked,
      closedAt,
      commit,
      id,
      milestone,
      owner,
      project,
      started,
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
      [otherProjects]: only !== undefined && context.projects.length > 1,
      projects: inventory.projects,
      schema: 2,
      store: inventory.store,
      ...(failure === undefined ? {} : { [inventoryStoreFailure]: failure }),
    };
    const selected = closed
      ? closedSince(items, from)
      : query === null
        ? items.filter((item) => !item.closed)
        : null;
    const found = selected === null ? findNamedWork(query!, items, complete) : null;
    const listing = selected ?? found!.matches;
    const show = shown(await assigneesRunning(context, listing));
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
