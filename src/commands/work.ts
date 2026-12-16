// The work group over one repository, which --root names (default: the working directory): `work
// check` and `work report`, and the store work verbs `work start|evidence|block|unblock|ready|
// finish|show|history`. The coordinator root for live state defaults to the environment.
import {
  coordinatorRoot,
  EXIT_INVALID,
  EXIT_OK,
  EXIT_USAGE,
  type Handler,
  type Io,
} from "../core/cli/io.ts";
import type { Options } from "../core/cli/usage.ts";
import { localGit } from "../core/git.ts";
import { WORK_STAGES, type WorkStage } from "../store/work-records/work.ts";
import { aiReviewSucceeded, runAiReview } from "../work/aiReview.ts";
import {
  type LiveContext,
  unrecordedDecisions,
  wakeWorkNotice,
  withCodexSpawn,
  workBlock as blockService,
  workEvidence as evidenceService,
  workFinish as finishService,
  workHistoryOf,
  workReady as readyService,
  workReviewHarness,
  workShow as showService,
  workStart as startService,
  workUnblock as unblockService,
} from "../work/live.ts";
import { checkWork, type Finding, type FindingCode } from "../workfiles/check.ts";
import { reportWork } from "../workfiles/report.ts";
import {
  CALLER,
  callerOf,
  parseOptions,
  refusalCode,
  required,
  systemClock,
  text,
  Usage,
  type Values,
  verbFamily,
} from "./args.ts";
import { selectedGeneration } from "./store/selected.ts";

export const WORK_OPTIONS = {} as const;
export const WORK_CHECK_OPTIONS = { decisions: { type: "boolean" } } as const;

export const WORK_START_OPTIONS = {
  ...CALLER,
  dispatch: { type: "string" },
  parent: { type: "string" },
} as const;
export const WORK_EVIDENCE_OPTIONS = {
  ...CALLER,
  ref: { type: "string" },
  sha: { type: "string" },
  stage: { type: "string" },
} as const;
export const WORK_BLOCK_OPTIONS = {
  ...CALLER,
  owner: { type: "string" },
  reason: { type: "string" },
} as const;
export const WORK_FINISH_OPTIONS = {
  ...CALLER,
  "previous-repository": { type: "string" },
} as const;
export const WORK_WRITE_OPTIONS = CALLER;
export const WORK_READ_OPTIONS = {} as const;

export const workCheck: Handler = (io, root, args) => {
  let decisions: boolean;
  try {
    decisions = parseOptions(WORK_CHECK_OPTIONS, args).values.decisions === true;
  } catch {
    io.err("coordination-kit: usage: coordination-kit work check [--decisions] [--root DIR]\n");
    return EXIT_USAGE;
  }
  const checked = checkWork(root);
  let findings: readonly Finding[] = checked.findings;
  if (decisions) {
    const extra: Finding[] = [];
    try {
      for (const missing of unrecordedDecisions(liveContext(io), root)) {
        extra.push({
          code: "decision-unrecorded" satisfies FindingCode,
          message: `store decision ${missing.decision} is not in the work file`,
          path: missing.path,
        });
      }
    } catch (error) {
      extra.push({
        code: "decisions-unavailable",
        message: `store decisions could not be read: ${refusalCode(error, "store_operation_failed")}`,
        path: "docs/work",
      });
    }
    findings = [...findings, ...extra];
  }
  const result = { ...checked, findings, ok: findings.length === 0 };
  io.out(`${JSON.stringify(result)}\n`);
  for (const finding of result.findings) {
    const at = finding.line === undefined ? finding.path : `${finding.path}:${finding.line}`;
    io.err(`coordination-kit: ${at}: ${finding.code}: ${finding.message}\n`);
  }
  return result.ok ? EXIT_OK : EXIT_INVALID;
};

export const workReport: Handler = (io, root, args) => {
  try {
    parseOptions(WORK_OPTIONS, args);
  } catch {
    io.err("coordination-kit: usage: coordination-kit work report [--root DIR]\n");
    return EXIT_USAGE;
  }
  const report = reportWork(io.coordinatorRoot ?? coordinatorRoot(io.env), root);
  io.out(`${JSON.stringify(report)}\n`);
  return report.coordinator.status === "unavailable" ? EXIT_INVALID : EXIT_OK;
};

function liveContext(io: Io): LiveContext {
  const generation = selectedGeneration(io);
  return {
    ...(generation === undefined ? {} : { generation }),
    clock: systemClock,
    coordinatorRoot: io.coordinatorRoot ?? coordinatorRoot(io.env),
    env: io.env,
    git: localGit(io.env),
  };
}

/** What a `work` store verb runs against: the live context and the repository `--root` names. */
interface WorkCommandContext extends LiveContext {
  readonly worktree: string;
}

/** The `work` store verbs' wrapper: each takes exactly one positional, the work item `ID`. */
const workFamily = verbFamily("work", (io, root): WorkCommandContext => ({
  ...liveContext(io),
  worktree: root,
}));

function verb(
  command: string,
  options: Options,
  action: (context: WorkCommandContext, values: Values, id: string) => unknown,
): Handler {
  return workFamily(command, options, (context, values, [id]) => action(context, values, id!), 1);
}

export const workStart = verb("work start", WORK_START_OPTIONS, async (context, values, id) => {
  const parent = text(values, "parent");
  const dispatch = text(values, "dispatch");
  const caller = callerOf(values);
  const live = parent === undefined ? context : await withCodexSpawn(context, caller);
  return startService(live, caller, {
    id,
    worktree: context.worktree,
    ...(dispatch === undefined ? {} : { dispatch }),
    ...(parent === undefined ? {} : { parent }),
  });
});

export const workEvidence = verb(
  "work evidence",
  WORK_EVIDENCE_OPTIONS,
  async (context, values, id) => {
    const stage = required(values, "stage");
    if (!(WORK_STAGES as readonly string[]).includes(stage)) {
      throw new Usage();
    }
    const ref = text(values, "ref");
    const caller = callerOf(values);
    const live = stage === "implemented" ? await withCodexSpawn(context, caller) : context;
    return evidenceService(live, caller, {
      id,
      sha: required(values, "sha"),
      stage: stage as WorkStage,
      worktree: context.worktree,
      ...(ref === undefined ? {} : { ref }),
    });
  },
);

export const workBlock = verb("work block", WORK_BLOCK_OPTIONS, (context, values, id) => {
  const owner = text(values, "owner");
  const written = blockService(context, callerOf(values), {
    id,
    reason: required(values, "reason"),
    worktree: context.worktree,
    ...(owner === undefined ? {} : { owner }),
  });
  return wakeWorkNotice(context, written);
});

export const workUnblock = verb("work unblock", WORK_WRITE_OPTIONS, (context, values, id) =>
  unblockService(context, callerOf(values), { id, worktree: context.worktree }),
);

export const workReview = workFamily(
  "work review",
  WORK_WRITE_OPTIONS,
  (context, values, [id]) =>
    runAiReview({
      effectiveHarness: () => workReviewHarness(context, context.worktree, id!),
      env: context.env,
      explicitCaller: values["native-id"] !== undefined,
      git: context.git,
      id: id!,
      root: context.worktree,
    }),
  1,
  (result) => (aiReviewSucceeded(result) ? EXIT_OK : EXIT_INVALID),
);

export const workReady = verb("work ready", WORK_WRITE_OPTIONS, async (context, values, id) => {
  const caller = callerOf(values);
  const live = await withCodexSpawn(context, caller);
  const written = readyService(live, caller, {
    id,
    worktree: context.worktree,
  });
  return wakeWorkNotice(live, written);
});

export const workFinish = verb("work finish", WORK_FINISH_OPTIONS, (context, values, id) => {
  const previousRepository = text(values, "previous-repository");
  return finishService(context, callerOf(values), {
    id,
    ...(previousRepository === undefined ? {} : { previousRepository }),
    worktree: context.worktree,
  });
});

export const workShow = verb("work show", WORK_READ_OPTIONS, (context, _values, id) =>
  showService(context, { id, worktree: context.worktree }),
);

export const workHistory = verb("work history", WORK_READ_OPTIONS, (context, _values, id) =>
  workHistoryOf(context, { id, worktree: context.worktree }),
);
