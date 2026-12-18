// The `work` family. An item is either proposed in the store with `work propose`, or described by
// its work file on the app's `main`; a proposal without a recorded candidate whose work file
// reaches `main` becomes a work-file item. Each verb names the item as `APP:ID`, or as `ID` in the
// app holding the working directory (or the only app). A verb that applies to one kind refuses
// the other with `work-verb-unsupported`, and a proposal-only verb on a replaced proposal with
// `work-file-authoritative`.
import { parseAddress } from "../core/address.ts";
import type { Io } from "../core/cli/io.ts";
import type { Options } from "../core/cli/usage.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { findNamedWork } from "../core/discovery.ts";
import { type GitRunner, localGit } from "../core/git.ts";
import {
  collectInventory,
  incomplete,
  statusStoreFailure,
  statusWorkOwner,
  type UnmatchedRequest,
  type WorkInventory,
} from "../status/collect.ts";
import { CLOSED } from "../status/derive.ts";
import { storeUnavailableReason } from "../status/sources.ts";
import { journalRenames, withStore } from "../store/context.ts";
import { isClosedProjectTask, type ProjectTask } from "../store/projects/tasks.ts";
import { ensure, ReasonedStoreError, reasonLine, StoreError } from "../store/types.ts";
import { WORK_STAGES, type WorkStage } from "../store/work-records/work.ts";
import { aiReviewSucceeded, runAiReview } from "../work/aiReview.ts";
import { type App, type ItemRef, listApps, resolveItem } from "../work/apps.ts";
import { CI_TIMEOUT_MAX_SECONDS, CI_TIMEOUT_SECONDS } from "../work/ci.ts";
import type { WorkContext } from "../work/context.ts";
import {
  wakeWorkNotice,
  workBlock as blockFile,
  workCancel as cancelFile,
  workCommit as commitFile,
  workHistoryOf,
  workReady as readyFile,
  workReviewSettings,
  workShow as showFile,
  workStart as startFile,
  workUnblock as unblockFile,
  workVerify as verifyFile,
} from "../work/live.ts";
import {
  defaultBranchCi,
  filedTask,
  listTasks,
  readTask,
  storedTask,
  taskAiReview,
  taskCancel,
  taskMerge,
  taskPr,
  taskPropose,
  taskReady,
  taskReplaceDependency,
  taskStart,
  taskVerify,
  taskWorkFile,
} from "../work/tasks.ts";
import { ownerAddress } from "../workfiles/owner.ts";
import {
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

export const WORK_PROPOSE_OPTIONS = {
  "ai-review": { type: "string" },
  "depends-on": { multiple: true, type: "string" },
  description: { type: "string" },
  owner: { type: "string" },
  title: { type: "string" },
} as const;
export const WORK_START_OPTIONS = {
  dispatch: { type: "string" },
  parent: { type: "string" },
} as const;
export const WORK_FILE_OPTIONS = {
  design: { type: "string" },
  write: { type: "boolean" },
} as const;
export const WORK_COMMIT_OPTIONS = {
  ref: { type: "string" },
  stage: { type: "string" },
} as const;
export const WORK_BLOCK_OPTIONS = {
  owner: { type: "string" },
  reason: { type: "string" },
} as const;
export const WORK_READY_OPTIONS = {
  base: { type: "string" },
  branch: { type: "string" },
  evidence: { type: "string" },
  head: { type: "string" },
  "refresh-policy": { type: "boolean" },
  summary: { type: "string" },
} as const;
export const WORK_AI_REVIEW_OPTIONS = {
  base: { type: "string" },
  head: { type: "string" },
} as const;
export const WORK_PR_OPTIONS = { number: { type: "string" } } as const;
export const WORK_MERGE_OPTIONS = { "ci-timeout": { type: "string" } } as const;
export const WORK_VERIFY_OPTIONS = {
  "ci-timeout": { type: "string" },
  evidence: { type: "string" },
} as const;
export const WORK_CANCEL_OPTIONS = { reason: { type: "string" } } as const;
export const WORK_REPLACE_OPTIONS = {
  dependency: { type: "string" },
  replacement: { type: "string" },
} as const;
export const WORK_ITEM_OPTIONS = {} as const;
export const WORK_LIST_OPTIONS = {
  audit: { type: "boolean" },
  closed: { type: "boolean" },
  since: { type: "string" },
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
      "project-primary-root-required",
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

/** The item's kind and its store proposal, which a work file on `main` may have replaced. */
async function kindOf(
  context: WorkContext,
  item: ItemRef,
): Promise<{ readonly kind: Kind; readonly proposal: ProjectTask | null }> {
  const proposal = await withStore(context, (store) => storedTask(context, store, item), {
    createMissing: false,
  });
  const kind = proposal === null || filedTask(context, item, proposal) ? "file" : "proposed";
  return { kind, proposal };
}

type Action = (
  context: WorkContext,
  values: Values,
  item: ItemRef,
  rest: readonly string[],
  proposal: ProjectTask | null,
) => unknown;

function unsupported(kind: Kind, proposal: ProjectTask | null): StoreError {
  if (proposal !== null && kind === "file") {
    return new ReasonedStoreError(
      "work-file-authoritative",
      "the work file on main replaced the proposal: use the work-file verbs",
    );
  }
  return new StoreError("work-verb-unsupported");
}

/** A verb over one item; `positionals` counts the item ID and any arguments after it. */
function verb(
  command: string,
  options: Options,
  actions: { readonly proposed?: Action; readonly file?: Action },
  positionals = 1,
  outcome?: (result: unknown) => Outcome,
) {
  return work(
    command,
    options,
    async (context, values, [id, ...rest]) => {
      const item = resolveItem(context.git, context.apps, context.cwd, id!);
      const { kind, proposal } = await kindOf(context, item);
      const action = actions[kind];
      if (action === undefined) {
        throw unsupported(kind, proposal);
      }
      return action(context, values, item, rest, proposal);
    },
    positionals,
    outcome,
  );
}

/** Work-file items take none of the options a proposed item's verb does. */
function none(values: Values): void {
  if (Object.values(values).some((value) => value !== undefined)) {
    throw new Usage("these options apply to proposed items without a work file on main");
  }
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
  ensure(owner !== null, "project-owner-unconfigured");
  return owner;
}

export const workPropose = work(
  "work propose",
  WORK_PROPOSE_OPTIONS,
  (context, values, [id]) => {
    const item = resolveItem(context.git, context.apps, context.cwd, id!);
    const aiReview = text(values, "ai-review");
    return taskPropose(context, item, {
      ...(aiReview === undefined ? {} : { aiReview }),
      dependsOn: (values["depends-on"] as string[] | undefined) ?? [],
      description: required(values, "description"),
      owner: ownerOf(item.app, text(values, "owner")),
      title: required(values, "title"),
    });
  },
  1,
);

export const workStart = verb("work start", WORK_START_OPTIONS, {
  file: (context, values, item) => {
    const parent = text(values, "parent");
    const dispatch = text(values, "dispatch");
    return startFile(context, item, {
      ...(dispatch === undefined ? {} : { dispatch }),
      ...(parent === undefined ? {} : { parent }),
    });
  },
  proposed: (context, values, item) => {
    if (values.parent !== undefined || values.dispatch !== undefined) {
      throw new Usage("--parent and --dispatch apply to work-file items");
    }
    return taskStart(context, item);
  },
});

export const workFile = verb("work file", WORK_FILE_OPTIONS, {
  file: (context, values, item) => {
    if (values.write === true) {
      throw new StoreError("work-file-exists");
    }
    if (values.design !== undefined) {
      throw new Usage("--design applies to a proposed item");
    }
    const { workFile } = showFile(context, item);
    if (workFile === null) {
      throw new StoreError("work-file-missing");
    }
    return `${workFile.path}\n`;
  },
  proposed: async (context, values, item) => {
    const design = text(values, "design");
    const written = await taskWorkFile(context, item, {
      write: values.write === true,
      ...(design === undefined ? {} : { design }),
    });
    // The rendered work file prints as is, ending in its own newline.
    return typeof written === "string" ? written : { schema: 1, ...written };
  },
});

export const workCommit = verb(
  "work commit",
  WORK_COMMIT_OPTIONS,
  {
    file: (context, values, item, [sha]) => {
      const stage = text(values, "stage") ?? "implemented";
      if (!(WORK_STAGES as readonly string[]).includes(stage)) {
        throw new Usage(`--stage must be one of ${WORK_STAGES.join(", ")}`);
      }
      const ref = text(values, "ref");
      return commitFile(context, item, {
        sha: sha!,
        stage: stage as WorkStage,
        ...(ref === undefined ? {} : { ref }),
      });
    },
  },
  2,
);

export const workBlock = verb("work block", WORK_BLOCK_OPTIONS, {
  file: (context, values, item) => {
    const owner = text(values, "owner");
    const written = blockFile(context, item, {
      reason: required(values, "reason"),
      ...(owner === undefined ? {} : { owner }),
    });
    return wakeWorkNotice(context, written);
  },
});

export const workUnblock = verb("work unblock", WORK_ITEM_OPTIONS, {
  file: (context, _values, item) => unblockFile(context, item),
});

export const workReady = verb("work ready", WORK_READY_OPTIONS, {
  file: (context, values, item) => {
    none(values);
    return wakeWorkNotice(context, readyFile(context, item));
  },
  proposed: (context, values, item) => {
    const base = text(values, "base");
    return taskReady(context, item, {
      branch: required(values, "branch"),
      evidence: required(values, "evidence"),
      head: required(values, "head"),
      refreshPolicy: values["refresh-policy"] === true,
      summary: required(values, "summary"),
      ...(base === undefined ? {} : { base }),
    });
  },
});

export const workAiReview = verb(
  "work ai-review",
  WORK_AI_REVIEW_OPTIONS,
  {
    file: (context, values, item) => {
      none(values);
      return runAiReview(workReviewSettings(context, item));
    },
    proposed: (context, values, item) => {
      const base = text(values, "base");
      return taskAiReview(context, item, {
        head: required(values, "head"),
        ...(base === undefined ? {} : { base }),
      });
    },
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

export const workPr = verb("work pr", WORK_PR_OPTIONS, {
  proposed: (context, values, item) => {
    const value = text(values, "number");
    if (value === undefined) {
      return taskPr(context, item);
    }
    const number = Number(value);
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(number)) {
      throw new Usage("--number must be a positive integer");
    }
    return taskPr(context, item, number);
  },
});

/** `--ci-timeout SECONDS`: how long merge and verify wait for CI, 0 to read it once. */
function ciTimeout(values: Values): number {
  const value = text(values, "ci-timeout");
  if (value === undefined) {
    return CI_TIMEOUT_SECONDS;
  }
  const seconds = Number(value);
  if (!/^\d+$/.test(value) || seconds > CI_TIMEOUT_MAX_SECONDS) {
    throw new Usage(
      `--ci-timeout must be a whole number of seconds from 0 to ${CI_TIMEOUT_MAX_SECONDS}`,
    );
  }
  return seconds;
}

export const workMerge = verb("work merge", WORK_MERGE_OPTIONS, {
  proposed: (context, values, item) => taskMerge(context, item, ciTimeout(values)),
});

export const workVerify = verb(
  "work verify",
  WORK_VERIFY_OPTIONS,
  {
    file: (context, values, item) => {
      none({ evidence: values.evidence });
      const seconds = ciTimeout(values);
      return verifyFile(context, item, (sha) => defaultBranchCi(context, item.app, sha, seconds));
    },
    proposed: (context, values, item) =>
      taskVerify(context, item, text(values, "evidence"), ciTimeout(values)),
  },
  1,
  // CI runs that failed or still run leave the item open: problems, not a refusal.
  (result) => {
    const { ci } = result as { ci?: { state: string } };
    return ci !== undefined && ci.state !== "passed" ? "problems" : undefined;
  },
);

export const workCancel = verb("work cancel", WORK_CANCEL_OPTIONS, {
  file: (context, values, item) => {
    none(values);
    return cancelFile(context, item);
  },
  proposed: (context, values, item) => taskCancel(context, item, required(values, "reason")),
});

export const workReplaceDependency = verb("work replace-dependency", WORK_REPLACE_OPTIONS, {
  proposed: (context, values, item) =>
    taskReplaceDependency(context, item, {
      dependency: required(values, "dependency"),
      replacement: required(values, "replacement"),
    }),
});

export const workShow = verb("work show", WORK_ITEM_OPTIONS, {
  // A replaced proposal's record stays visible as `proposal`.
  file: (context, _values, item, _rest, proposal) => ({
    kind: "file",
    ...showFile(context, item),
    ...(proposal === null ? {} : { proposal }),
  }),
  proposed: async (context, _values, item) => ({
    app: item.app.id,
    id: item.id,
    kind: "proposed",
    schema: 1,
    task: await readTask(context, item),
  }),
});

export const workHistory = verb("work history", WORK_ITEM_OPTIONS, {
  file: (context, _values, item) => workHistoryOf(context, item),
});

interface Listed {
  readonly app: string;
  readonly id: string;
  readonly kind: Kind;
  readonly title: string | null;
  readonly owner: string | null;
  /** The work file's derived status, or a proposed item's lifecycle state. */
  readonly milestone: string;
  readonly blocked: boolean;
  /** When a closed item closed; null for open items and unknown times. */
  readonly closedAt: string | null;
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
      app: item.app,
      blocked: item.blocked,
      closed: CLOSED.has(item.status),
      closedAt: CLOSED.has(item.status) ? item.completedAt : null,
      id: item.id,
      kind: "file",
      milestone: item.status,
      owner: item[statusWorkOwner] ?? null,
      title: item.title,
      userOriginated: item.userOriginated,
    });
  }
  let failure: unknown = inventory[statusStoreFailure];
  try {
    await withStore(
      context,
      (store) => {
        for (const task of listTasks(context, store)) {
          if (task.appId !== null) {
            items.set(`${task.appId}:${task.id}`, {
              app: task.appId,
              blocked: false,
              closed: isClosedProjectTask(task.state),
              closedAt: isClosedProjectTask(task.state) ? (task.closure?.at ?? null) : null,
              id: task.id,
              kind: "proposed",
              milestone: task.state,
              owner: task.owner,
              title: task.title,
              // Only work files and imported requests record who asked for the work.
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

/** The `--closed` selection: items and unmatched requests closed at or after `since`. */
function closedSince(
  items: readonly Listed[],
  requests: readonly UnmatchedRequest[],
  since: string,
  audit: boolean,
): { readonly items: readonly Listed[]; readonly requests: readonly UnmatchedRequest[] } {
  const from = Date.parse(since);
  const after = (at: string | null): at is string => at !== null && Date.parse(at) >= from;
  const newest = (left: string, right: string) => (left < right ? 1 : left > right ? -1 : 0);
  return {
    items: items
      .filter((item) => after(item.closedAt) && (!audit || item.userOriginated))
      .sort((left, right) => newest(left.closedAt!, right.closedAt!)),
    requests: requests
      .filter((request) => after(request.closedAt) && (!audit || request.userSource))
      .sort((left, right) => newest(left.closedAt!, right.closedAt!)),
  };
}

/** The listed fields of an item: `closed` and `userOriginated` serve the selection only. */
function shown(item: Listed): Omit<Listed, "closed" | "userOriginated"> {
  const { app, blocked, closedAt, id, kind, milestone, owner, title } = item;
  return { app, blocked, closedAt, id, kind, milestone, owner, title };
}

/**
 * `work list [TEXT]`: the open items and open requests without a work file, or every item whose ID
 * or title matches TEXT, with its milestone.
 * `work list --closed --since T [--audit]`: the items and unmatched requests closed at or after T,
 * newest first; `--audit` keeps the user-originated ones.
 */
export const workList = work(
  "work list",
  WORK_LIST_OPTIONS,
  async (context, values, positionals) => {
    const query = positionals[0] ?? null;
    const since = text(values, "since");
    const audit = values.audit === true;
    const closed = values.closed === true;
    if (closed ? since === undefined || query !== null : since !== undefined || audit) {
      throw new Usage("--closed takes --since and no TEXT; --since and --audit need --closed");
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
    if (from !== null) {
      const selected = closedSince(items, inventory.unmatchedRequests, from, audit);
      return {
        ...common,
        audit,
        items: selected.items.map(shown),
        requests: selected.requests,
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
        requests: inventory.unmatchedRequests.filter((request) => request.closedAt === null),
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
