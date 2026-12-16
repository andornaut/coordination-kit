// The standalone lifecycle. The project owner performs external actions explicitly, using
// the task's recorded candidate and review policy as the merge fence.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import { createForge, ForgeError } from "../../adapters/forge/index.ts";
import { EXIT_INVALID, EXIT_OK } from "../../core/cli/io.ts";
import {
  discoverExternalRoot,
  externalFileExists,
} from "../../core/configuration/externalPaths.ts";
import { loadExternalLayout, loadLayout } from "../../core/configuration/layout.ts";
import {
  STANDALONE_CONFIG_FILE,
  type StandaloneConfig,
  validateStandaloneConfig,
} from "../../core/configuration/standalone.ts";
import { findNamedWork } from "../../core/discovery.ts";
import { writeDurable } from "../../core/files/durable.ts";
import { LockBusy, withLock } from "../../core/files/lock.ts";
import { localGit, systemGit } from "../../core/git.ts";
import { resolveHarness } from "../../registry/resolve.ts";
import { registry, withStore } from "../../store/context.ts";
import { Store } from "../../store/db.ts";
import { holdGuard, listQuestions, storeHolds } from "../../store/decisions/questions.ts";
import { closeProjectTask, replaceProjectDependency } from "../../store/projects/dependencies.ts";
import {
  approveProjectReview,
  approveProjectTask,
  landProjectTask,
  linkProjectReview,
  listProjectTasks,
  mergeProjectTask,
  type ProjectTask,
  type ProjectTaskActor,
  proposeProjectTask,
  readProjectTask,
  readyProjectTask,
  startProjectTask,
} from "../../store/projects/tasks.ts";
import { resolveOperator } from "../../store/sessions/identity.ts";
import { ensure, StoreError } from "../../store/types.ts";
import {
  aiReviewOverride,
  aiReviewSucceeded,
  requireAiReview,
  runAiReview,
} from "../../work/aiReview.ts";
import { projectBase, projectCandidate, projectLanding } from "../../work/projectGit.ts";
import { checkSharedCandidate } from "../../work/sync.ts";
import { proseLines } from "../../workfiles/docsAudit.ts";
import {
  CALLER,
  callerOf,
  required,
  systemClock,
  text,
  Usage,
  type Values,
  verbFamily,
} from "../args.ts";
import { ensureProjectDirectory, projectRole, projectRoot, qualifyWorktree } from "./init.ts";

export const TASK_READ_OPTIONS = {} as const;
export const TASK_WORK_FILE_OPTIONS = {
  worktree: { type: "string" },
  write: { type: "boolean" },
} as const;
export const TASK_FIND_OPTIONS = { owner: { type: "string" } } as const;
export const TASK_WRITE_OPTIONS = { ...CALLER, role: { type: "string" } } as const;
export const TASK_START_OPTIONS = {
  ...TASK_WRITE_OPTIONS,
  "dependency-root": { multiple: true, type: "string" },
} as const;
export const TASK_PROPOSE_OPTIONS = {
  ...TASK_WRITE_OPTIONS,
  "ai-review": { type: "string" },
  "depends-on": { multiple: true, type: "string" },
  owner: { type: "string" },
  scope: { type: "string" },
  title: { type: "string" },
} as const;
export const TASK_APPROVE_OPTIONS = {
  ...TASK_WRITE_OPTIONS,
  approval: { type: "string" },
} as const;
export const TASK_CLOSE_OPTIONS = {
  ...TASK_APPROVE_OPTIONS,
  as: { type: "string" },
  reason: { type: "string" },
} as const;
export const TASK_REPLACE_OPTIONS = {
  ...TASK_START_OPTIONS,
  ...TASK_APPROVE_OPTIONS,
  dependency: { type: "string" },
  replacement: { type: "string" },
} as const;
export const TASK_REVIEW_APPROVE_OPTIONS = {
  ...TASK_APPROVE_OPTIONS,
  head: { type: "string" },
  revision: { type: "string" },
} as const;
export const TASK_AI_REVIEW_OPTIONS = {
  ...TASK_WRITE_OPTIONS,
  base: { type: "string" },
  head: { type: "string" },
} as const;
export const TASK_READY_OPTIONS = {
  ...TASK_WRITE_OPTIONS,
  base: { type: "string" },
  branch: { type: "string" },
  evidence: { type: "string" },
  head: { type: "string" },
  "refresh-policy": { type: "boolean" },
  summary: { type: "string" },
} as const;
export const TASK_LINK_OPTIONS = { ...TASK_WRITE_OPTIONS, number: { type: "string" } } as const;
export const TASK_VERIFY_OPTIONS = { ...TASK_WRITE_OPTIONS, evidence: { type: "string" } } as const;

const task = verbFamily("task", (io, root) => {
  const externalRoot = io.externalRoot;
  const git = externalRoot === undefined ? systemGit(io.env, undefined, 30_000) : localGit(io.env);
  let primary: string;
  try {
    primary = projectRoot(git, root);
  } catch {
    throw Object.assign(new StoreError("project-primary-root-required"), {
      reason: "use --root with the primary checkout",
    });
  }
  const layout =
    externalRoot === undefined ? loadLayout(primary) : loadExternalLayout(primary, externalRoot);
  const settings = layout.project;
  ensure(settings !== undefined, "standalone-project-required");
  const branch = settings.defaultBranch ?? "main";
  const remote = settings.remote ?? "origin";
  return {
    branch,
    clock: systemClock,
    cwd: io.cwd,
    env: io.env,
    git,
    layout,
    remote,
    settings,
    target: `refs/remotes/${remote}/${branch}`,
  };
});

type Context = Parameters<Parameters<typeof task>[2]>[0];
type Candidate = NonNullable<ProjectTask["candidate"]>;

function exactTask(store: Store, id: string): ProjectTask {
  const record = readProjectTask(store.index, id);
  ensure(record !== null && record !== undefined, "project-task-missing");
  return record;
}

function candidateOf(record: ProjectTask): Candidate {
  ensure(record.candidate !== null && record.candidate !== undefined, "project-task-not-ready");
  return record.candidate;
}

function withTasks<T>(context: Context, action: (store: Store) => T): Promise<T> {
  return withStore(context, action, { createMissing: false });
}

function taskCaller(
  roles: ReturnType<typeof registry>,
  env: NodeJS.ProcessEnv,
  values: Values,
): ProjectTaskActor | undefined {
  const role = text(values, "role");
  const options = callerOf(values);
  if (role !== undefined) {
    ensure(
      options.nativeId === undefined && options.worker === undefined,
      "project-actor-selector-conflict",
    );
    return { nativeId: null, role };
  }
  const actor = resolveOperator(roles, env, options);
  return actor.role === null ? undefined : { ...actor, role: actor.role };
}

async function mutate<T extends { readonly task: ProjectTask }>(
  context: Context,
  values: Values,
  id: string,
  route: "maintainer" | "owner",
  action: (store: Store, actor: ProjectTaskActor) => T | Promise<T>,
): Promise<T> {
  try {
    // Keep a task update and its external action ordered. The store itself still uses short
    // transactions. Closing the command releases the process-owned lock.
    const lock = join(context.layout.varDir, "project-tasks.lock");
    if (context.layout.externalRoot !== undefined) {
      externalFileExists(lock);
    }
    return await withLock(
      lock,
      () => {
        const roles = registry(context);
        const caller = taskCaller(roles, context.env, values);
        const maintainer = context.settings.project.roles[0]!;
        ensure(caller?.worker === undefined, "invalid-project-task-actor");
        return withStore(context, async (store) => {
          const checkRole = (role: string) => {
            const binding = Object.hasOwn(roles.roles, role) ? roles.roles[role] : undefined;
            ensure(
              binding === undefined
                ? context.settings.project.roles.includes(role)
                : binding.ownership === "active" &&
                    binding.phase !== "held" &&
                    binding.phase !== "source-held",
              "project-actor-inactive",
            );
            const harness = binding === undefined ? null : resolveHarness(roles, role);
            ensure(
              holdGuard(store, role, harness, context.layout).status === "clear",
              "project-role-held",
            );
          };
          if (caller !== undefined) {
            checkRole(caller.role);
          }
          if (route === "maintainer" && caller?.role !== maintainer) {
            checkRole(maintainer);
          }
          const role = route === "owner" ? exactTask(store, id).owner : maintainer;
          if (route === "owner" && role !== caller?.role) {
            checkRole(role);
          }
          return action(store, {
            nativeId: caller?.nativeId ?? null,
            role: caller?.role ?? role,
          });
        });
      },
      { nonBlocking: true },
    );
  } catch (error) {
    if (error instanceof LockBusy) {
      throw new StoreError("project-operation-in-progress");
    }
    if (error instanceof ForgeError) {
      throw new StoreError(error.code);
    }
    throw error;
  }
}

function approval(values: Values) {
  return { kind: "user-decision" as const, ref: required(values, "approval") };
}

function forge(context: Context) {
  const target = context.settings.integration;
  ensure(target !== undefined, "project-forge-unconfigured");
  return createForge({ ...target, requiredChecks: target.requiredChecks ?? [] });
}

function git(context: Context, args: readonly string[], failure: string): string {
  try {
    const run =
      args[0] === "fetch" || args[0] === "push"
        ? systemGit(context.env, undefined, 30_000)
        : context.git;
    return run(context.layout.root, args).trim();
  } catch {
    throw new StoreError(failure);
  }
}

function refresh(context: Context, branch = context.branch, explicitMerge = false): void {
  if (context.layout.externalRoot !== undefined && !explicitMerge) {
    return;
  }
  const ref = `refs/heads/${branch}`;
  const tracking = `refs/remotes/${context.remote}/${branch}`;
  git(
    context,
    ["fetch", "--no-tags", "--", context.remote, `${ref}:${tracking}`],
    "project-fetch-failed",
  );
}

function branchOf(context: Context, values: Values): string {
  const branch = required(values, "branch");
  ensure(
    /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(branch) &&
      branch !== context.branch &&
      branch !== "coordination-kit-work",
    "invalid-project-branch",
  );
  git(context, ["check-ref-format", `refs/heads/${branch}`], "invalid-project-branch");
  return branch;
}

function reviewNumber(values: Values): number {
  const number = Number(required(values, "number"));
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new Usage();
  }
  return number;
}

type Review = Awaited<ReturnType<ReturnType<typeof forge>["read"]>>;

function checkReview(context: Context, candidate: Candidate, review: Review): void {
  ensure(
    review.base === context.branch &&
      review.head === candidate.branch &&
      review.headSha === candidate.headSha,
    "project-review-head-mismatch",
  );
}

function exactApproval(record: ProjectTask, candidate: Candidate): void {
  ensure(
    record.reviewApproval?.headSha === candidate.headSha &&
      record.reviewApproval.candidateRevision === record.candidateRevision,
    "project-review-approval-required",
  );
}

const VERIFICATION_SECTION = "\n\n## Verification\n\n";
const OUTCOME_HEADING = "## Outcome";
const VERIFICATION_STUB = [
  `${VERIFICATION_SECTION}<!-- Describe the checks and expected results. -->`,
  "",
  OUTCOME_HEADING,
  "",
  "<!-- Record exact-revision results and evidence when available. -->",
  "",
].join("\n");

function taskFile(record: ProjectTask, legacy: boolean): string {
  ensure(record.state !== "declined" && record.state !== "cancelled", "project-task-closed");
  const admission = record.approval ?? record.start;
  ensure(admission !== null, "project-task-not-started");
  const hasDependencies = record.dependsOn.length > 0;
  return [
    `# ${record.title}`,
    "",
    `Task: ${record.id}`,
    `Owner: ${record.owner}`,
    `${record.approval === null ? "Started" : "Approved"}: ${admission.at.slice(0, 10)}`,
    ...(legacy && hasDependencies ? [`Depends on: ${record.dependsOn.join(", ")}`] : []),
    "",
    record.approval === null ? "## Scope" : "## Approved scope",
    "",
    record.scope,
    ...(!legacy && hasDependencies
      ? [
          "",
          "## References",
          "",
          `Depends on: ${record.dependsOn.map((id) => (id.includes(":") ? id : `[${id}](${id}.md)`)).join(", ")}`,
        ]
      : []),
  ]
    .join("\n")
    .trim();
}

function validTaskFile(file: string, record: ProjectTask): boolean {
  if (file === taskFile(record, true)) {
    return true;
  }
  const prefix = taskFile(record, false) + VERIFICATION_SECTION;
  if (!file.startsWith(prefix)) {
    return false;
  }
  // A peer heading could make check prose look like another approved section.
  const lines = proseLines(file.slice(prefix.length));
  const outcome = lines.indexOf(OUTCOME_HEADING);
  return (
    outcome >= 0 &&
    !lines.some(
      (line, index) =>
        (index !== outcome && /^ {0,3}(?:#{1,2}(?:[ \t]|$)|<h[12](?=[\s/>]))/iu.test(line)) ||
        (/^ {0,3}(?:=+|-+)[ \t]*$/u.test(line) && Boolean(lines[index - 1]?.trim())),
    )
  );
}

function hashPolicy(fields: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

function targetFields(settings: StandaloneConfig): readonly unknown[] {
  return [
    settings.remote ?? "origin",
    settings.defaultBranch ?? "main",
    settings.integration?.provider,
    settings.integration?.repository,
    settings.integration?.hostname,
  ];
}

function policySha(settings: StandaloneConfig): string {
  return hashPolicy([
    settings.review,
    ...targetFields(settings),
    settings.integration?.mergeMethod,
    [...(settings.integration?.requiredChecks ?? [])].sort(),
  ]);
}

function originalTarget(context: Context, candidate: Candidate): void {
  if (candidate.policySha === policySha(context.settings)) {
    return;
  }
  let target = candidate.targetPolicySha;
  if (target === undefined && context.layout.externalRoot === undefined) {
    // Legacy candidates carry only the full policy digest. Their committed base can prove
    // which target was approved if it contains the exact settings used at readiness.
    try {
      const source = context.git(context.layout.root, [
        "show",
        `${candidate.baseSha}:${STANDALONE_CONFIG_FILE}`,
      ]);
      const prior = validateStandaloneConfig(JSON.parse(source));
      if (policySha(prior) === candidate.policySha) {
        target = hashPolicy(targetFields(prior));
      }
    } catch {
      throw new StoreError("project-original-policy-unverified");
    }
  }
  ensure(target !== undefined, "project-original-policy-unverified");
  ensure(target === hashPolicy(targetFields(context.settings)), "project-merge-target-changed");
}

export const taskList = task("task list", TASK_READ_OPTIONS, (context) =>
  withTasks(context, (store) => ({
    schema: 1,
    tasks: listProjectTasks(store.index),
  })),
);

function readIfAvailable<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

export const taskFind = task(
  "task find",
  TASK_FIND_OPTIONS,
  async (context, values, [query]) => {
    const ownerRole = text(values, "owner");
    if (ownerRole !== undefined) {
      ensure(context.settings.project.roles.includes(ownerRole), "project-owner-unconfigured");
    }
    try {
      return await withTasks(context, (store) => {
        const repository = context.settings.project.id;
        const records = listProjectTasks(store.index).filter(
          (item) => ownerRole === undefined || item.owner === ownerRole,
        );
        const result = findNamedWork(query!, records, true);
        if (result.matches.length === 0) {
          return { schema: 1, ...result };
        }
        const pending = readIfAvailable(() => listQuestions(store, { states: ["pending"] }));
        const matches = result.matches.map((item) => {
          const ref = { id: item.id, repository };
          const holds = readIfAvailable(() =>
            storeHolds(store, ref, { appId: null, owner: item.owner }),
          );
          const questions =
            pending?.filter(
              (question) =>
                question.work === item.id ||
                (question.dependsOn ?? question.codex?.dependsOn)?.some(
                  (dependency) => dependency.repository === repository && dependency.id === item.id,
                ),
            ) ?? null;
          return { ...item, holds, questions };
        });
        const complete = matches.every((item) => item.holds !== null && item.questions !== null);
        return {
          ...result,
          matches,
          schema: 1,
          status: complete ? result.status : "unavailable",
        };
      });
    } catch {
      return { schema: 1, ...findNamedWork<ProjectTask>(query!, [], false) };
    }
  },
  1,
  (result) => (result.status === "unavailable" ? EXIT_INVALID : EXIT_OK),
);

export const taskShow = task(
  "task show",
  TASK_READ_OPTIONS,
  (context, _values, [id]) =>
    withTasks(context, (store) => ({ schema: 1, task: exactTask(store, id!) })),
  1,
);

export const taskWorkFile = task(
  "task work-file",
  TASK_WORK_FILE_OPTIONS,
  (context, values, [id]) => {
    const worktree = text(values, "worktree");
    if (values.write !== true && worktree !== undefined) {
      throw new Usage("--worktree requires --write");
    }
    return withTasks(context, (store) => {
      const record = exactTask(store, id!);
      const content = `${taskFile(record, false)}${VERIFICATION_STUB}`;
      if (values.write !== true) {
        return content;
      }
      const { externalRoot, root } = context.layout;
      let checkout = externalRoot;
      if (checkout === undefined) {
        const selected =
          worktree ??
          relative(root, context.git(context.cwd, ["rev-parse", "--show-toplevel"]).trimEnd());
        checkout = join(root, qualifyWorktree(context.git, root, selected || "."));
      } else if (worktree !== undefined) {
        throw new Usage("--worktree is unavailable for external projects");
      }
      const docs = join(checkout, "docs");
      const directory = join(docs, "work");
      for (const path of [docs, directory]) {
        ensureProjectDirectory(path);
      }
      const path = join(directory, `${record.id}.md`);
      writeDurable(path, content, {
        exclusive: true,
        mode: externalRoot === undefined ? 0o644 : 0o600,
      });
      return { id: record.id, path, schema: 1 };
    });
  },
  1,
);

export const taskPropose = task(
  "task propose",
  TASK_PROPOSE_OPTIONS,
  (context, values, [id]) =>
    mutate(context, values, id!, "maintainer", (store, actor) => {
      const assigned = projectRole(values, "owner", context.settings.project.roles);
      const dependencies = (values["depends-on"] as string[] | undefined) ?? [];
      ensure(
        !dependencies.some((dep) => dep.startsWith(`${context.settings.project.id}:`)),
        "invalid-project-task-dependency",
      );
      ensure(context.settings.project.roles.includes(assigned), "project-owner-unconfigured");
      const aiReview = aiReviewOverride(values["ai-review"]);
      return proposeProjectTask(store, actor, {
        ...(aiReview === undefined ? {} : { aiReview }),
        dependsOn: dependencies,
        id: id!,
        owner: assigned,
        scope: required(values, "scope"),
        title: required(values, "title"),
      });
    }),
  1,
);

export const taskApprove = task(
  "task approve",
  TASK_APPROVE_OPTIONS,
  (context, values, [id]) =>
    mutate(context, values, id!, "maintainer", (store, actor) =>
      approveProjectTask(store, actor, id!, approval(values)),
    ),
  1,
);

/** Resolve only explicitly supplied local checkouts. No private paths enter the item. */
function dependencyLookup(context: Context, values: Values) {
  const roots = new Map<string, ReturnType<typeof loadLayout>>();
  const git = localGit(context.env);
  const env = { ...context.env, COORDINATION_KIT_EXTERNAL_ROOT: undefined };
  for (const path of (values["dependency-root"] as string[] | undefined) ?? []) {
    const root = resolve(context.cwd, path);
    const external = discoverExternalRoot(git, root, env);
    const layout =
      external === undefined
        ? loadLayout(projectRoot(git, root))
        : loadExternalLayout(root, external, git);
    const id = layout.project?.project.id;
    ensure(
      id && id !== context.settings.project.id && !roots.has(id),
      "project-task-dependency-root-invalid",
    );
    roots.set(id, layout);
  }
  return (ref: string) => {
    const [name, id] = ref.split(":");
    const layout = roots.get(name!);
    ensure(layout, "project-task-dependency-root-required");
    const store = Store.readLayout(context, layout, "inspect");
    try {
      return store ? readProjectTask(store.index, id!) : null;
    } finally {
      store?.close();
    }
  };
}

export const taskStart = task(
  "task start",
  TASK_START_OPTIONS,
  (context, values, [id]) =>
    mutate(context, values, id!, "owner", (store, actor) =>
      startProjectTask(store, actor, id!, dependencyLookup(context, values)),
    ),
  1,
);

export const taskClose = task(
  "task close",
  TASK_CLOSE_OPTIONS,
  (context, values, [id]) =>
    mutate(context, values, id!, "maintainer", async (store, actor) => {
      const reference = text(values, "approval");
      const state = required(values, "as");
      if (state !== "declined" && state !== "cancelled") {
        throw new Usage();
      }
      const reason = required(values, "reason");
      const record = exactTask(store, id!);
      if (state === "cancelled" && record.state === "ready") {
        await verifyUnmerged(context, record, candidateOf(record));
      }
      return closeProjectTask(store, actor, record.id, {
        ...(reference === undefined ? {} : { approval: { kind: "user-decision", ref: reference } }),
        reason,
        state,
      });
    }),
  1,
);

export const taskReplaceDependency = task(
  "task replace-dependency",
  TASK_REPLACE_OPTIONS,
  (context, values, [id]) =>
    mutate(context, values, id!, "maintainer", (store, actor) =>
      replaceProjectDependency(
        store,
        actor,
        id!,
        {
          approval: approval(values),
          dependency: required(values, "dependency"),
          replacement: required(values, "replacement"),
        },
        dependencyLookup(context, values),
      ),
    ),
  1,
);

export const taskAiReview = task(
  "task review",
  TASK_AI_REVIEW_OPTIONS,
  async (context, values, [id]) => {
    const record = await withTasks(context, (store) => exactTask(store, id!));
    const head = required(values, "head");
    const base =
      text(values, "base") ?? projectBase(context.git, context.layout.root, context.target);
    projectCandidate(context.git, context.layout.root, {
      baseSha: base,
      headSha: head,
      remoteRef: context.target,
    });
    return runAiReview({
      base,
      effectiveHarness: () => resolveHarness(registry(context), record.owner),
      env: context.env,
      explicitCaller: values["native-id"] !== undefined || values.role !== undefined,
      ...(context.layout.externalRoot === undefined
        ? {}
        : { externalRoot: context.layout.externalRoot }),
      git: context.git,
      head,
      id: record.id,
      ...(record.aiReview === undefined ? {} : { override: record.aiReview }),
      root: context.layout.root,
      scope: record.scope,
      target: context.target,
    });
  },
  1,
  (result) => (aiReviewSucceeded(result) ? EXIT_OK : EXIT_INVALID),
);

function candidateWorkFile(context: Context, id: string, head: string): string {
  const { externalRoot } = context.layout;
  if (externalRoot === undefined) {
    return git(context, ["show", `${head}:docs/work/${id}.md`], "project-work-file-required");
  }
  const docs = join(externalRoot, "docs");
  const directory = join(docs, "work");
  const path = join(directory, `${id}.md`);
  try {
    ensure(
      lstatSync(docs).isDirectory() &&
        lstatSync(directory).isDirectory() &&
        lstatSync(path).isFile(),
      "project-work-file-required",
    );
    return readFileSync(path, "utf8").trim();
  } catch {
    throw new StoreError("project-work-file-required");
  }
}

function requireTaskReview(
  context: Context,
  values: Values,
  role: string,
  record: ProjectTask,
  base: string,
  head: string,
): void {
  requireAiReview({
    base,
    effectiveHarness: () => resolveHarness(registry(context), role),
    env: context.env,
    explicitCaller: values["native-id"] !== undefined || values.role !== undefined,
    ...(context.layout.externalRoot === undefined
      ? {}
      : { externalRoot: context.layout.externalRoot }),
    git: context.git,
    head,
    id: record.id,
    ...(record.aiReview === undefined ? {} : { override: record.aiReview }),
    reviewCommand: `coordination-kit task review ${record.id} --base ${base} --head ${head}`,
    root: context.layout.root,
    scope: record.scope,
    target: context.target,
  });
}

export const taskReady = task(
  "task ready",
  TASK_READY_OPTIONS,
  (context, values, [id]) =>
    mutate(context, values, id!, "owner", async (store, actor) => {
      const record = exactTask(store, id!);
      const branch = branchOf(context, values);
      const headSha = required(values, "head");
      const requestedBase = text(values, "base");
      const refreshPolicy = values["refresh-policy"] === true;
      const policy = policySha(context.settings);
      const previous = record.candidate;
      if (refreshPolicy) {
        ensure(
          record.state === "ready" &&
            previous?.headSha === headSha &&
            previous.policySha !== policy,
          "project-policy-refresh-unavailable",
        );
        ensure(
          previous.branch === branch &&
            (requestedBase === undefined || requestedBase === previous.baseSha),
          "project-candidate-conflict",
        );
        await verifyUnmerged(context, record, previous);
      }
      const baseSha =
        requestedBase ??
        (refreshPolicy ? previous?.baseSha : undefined) ??
        projectBase(context.git, context.layout.root, context.target);
      const proof = projectCandidate(context.git, context.layout.root, {
        baseSha,
        headSha,
        remoteRef: context.target,
      });
      const file = candidateWorkFile(context, record.id, headSha);
      ensure(validTaskFile(file, record), "project-work-file-mismatch");
      requireTaskReview(context, values, actor.role, record, baseSha, headSha);
      return {
        ...readyProjectTask(
          store,
          actor,
          record.id,
          {
            baseSha,
            branch,
            evidence: required(values, "evidence"),
            headSha,
            policySha: policy,
            review: context.settings.review,
            summary: required(values, "summary"),
            ...(previous?.headSha === headSha &&
            previous.policySha === policy &&
            previous.targetPolicySha === undefined
              ? {}
              : { targetPolicySha: hashPolicy(targetFields(context.settings)) }),
          },
          refreshPolicy,
        ),
        changedPaths: proof.changedPaths,
      };
    }),
  1,
);

export const taskApproveReview = task(
  "task approve-review",
  TASK_REVIEW_APPROVE_OPTIONS,
  (context, values, [id]) =>
    mutate(context, values, id!, "maintainer", (store, actor) => {
      const record = exactTask(store, id!);
      changedPolicy(context, candidateOf(record));
      return approveProjectReview(
        store,
        actor,
        record.id,
        required(values, "head"),
        approval(values),
        text(values, "revision"),
      );
    }),
  1,
);

export const taskOpenReview = task(
  "task open-review",
  TASK_WRITE_OPTIONS,
  (context, values, [id]) => {
    ensure(
      context.layout.externalRoot === undefined,
      "project-external-forge-mutation-unsupported",
    );
    return mutate(context, values, id!, "owner", async (store, actor) => {
      const record = exactTask(store, id!);
      const candidate = candidateOf(record);
      ensure(record.state === "ready" && candidate.review === "pr", "project-pr-review-required");
      changedPolicy(context, candidate);
      if (record.reviewRequest !== null) {
        return { duplicate: true, task: record };
      }
      refresh(context, candidate.branch);
      const pushed = projectBase(
        context.git,
        context.layout.root,
        `refs/remotes/${context.remote}/${candidate.branch}`,
      );
      ensure(pushed === candidate.headSha, "project-review-head-mismatch");
      checkSharedCandidate(context, store, record.id);
      const review = await forge(context).create({
        base: context.branch,
        body: [
          candidate.summary,
          "",
          `Task: ${record.id}`,
          `Revision: ${candidate.headSha}`,
          `Checks: ${candidate.evidence}`,
        ].join("\n"),
        head: candidate.branch,
        headSha: candidate.headSha,
        title: record.title,
      });
      checkReview(context, candidate, review);
      return linkProjectReview(store, actor, record.id, candidate.headSha, review);
    });
  },
  1,
);

export const taskLinkReview = task(
  "task link-review",
  TASK_LINK_OPTIONS,
  (context, values, [id]) => {
    ensure(
      context.layout.externalRoot === undefined,
      "project-external-forge-mutation-unsupported",
    );
    return mutate(context, values, id!, "owner", async (store, actor) => {
      const record = exactTask(store, id!);
      const candidate = candidateOf(record);
      ensure(candidate.review === "pr", "project-pr-review-required");
      changedPolicy(context, candidate);
      const review = await forge(context).read(reviewNumber(values));
      checkReview(context, candidate, review);
      ensure(review.state !== "closed", "project-review-closed");
      return linkProjectReview(store, actor, record.id, candidate.headSha, review);
    });
  },
  1,
);

function landing(context: Context, candidate: Candidate, review?: Review) {
  return projectLanding(
    context.git,
    context.layout.root,
    { baseSha: candidate.baseSha, headSha: candidate.headSha, remoteRef: context.target },
    review?.mergeSha == null
      ? undefined
      : { headSha: review.headSha, mergeSha: review.mergeSha, remoteRef: context.target },
  );
}

async function readLinkedReview(
  context: Context,
  record: ProjectTask,
  candidate: Candidate,
): Promise<Review> {
  ensure(
    record.reviewRequest !== null &&
      record.reviewRequest.candidateRevision === record.candidateRevision,
    "project-review-link-required",
  );
  const review = await forge(context).read(record.reviewRequest.number);
  checkReview(context, candidate, review);
  return review;
}

function changedPolicy(context: Context, candidate: Candidate): void {
  ensure(
    candidate.review === context.settings.review &&
      candidate.policySha === policySha(context.settings),
    "project-review-policy-changed",
  );
}

async function verifyUnmerged(
  context: Context,
  record: ProjectTask,
  candidate: Candidate,
): Promise<void> {
  originalTarget(context, candidate);
  if (candidate.review === "pr" && record.reviewRequest !== null) {
    const review = await readLinkedReview(context, record, candidate);
    ensure(review.state !== "merged", "project-merge-already-observed");
  }
  refresh(context);
  try {
    landing(context, candidate);
  } catch (error) {
    if (error instanceof StoreError && error.code === "project-candidate-not-landed") {
      return;
    }
    throw error;
  }
  throw new StoreError("project-merge-already-observed");
}

export const taskMerge = task(
  "task merge",
  TASK_WRITE_OPTIONS,
  (context, values, [id]) => {
    return mutate(context, values, id!, "owner", async (store, actor) => {
      const record = exactTask(store, id!);
      const candidate = candidateOf(record);
      ensure(record.state === "ready", "project-task-not-ready");
      changedPolicy(context, candidate);
      if (candidate.review !== "off") {
        exactApproval(record, candidate);
      }
      if (candidate.review === "pr") {
        ensure(
          context.layout.externalRoot === undefined,
          "project-external-forge-mutation-unsupported",
        );
        const review = await readLinkedReview(context, record, candidate);
        ensure(review.state === "open", "project-review-not-open");
        checkSharedCandidate(context, store, record.id);
        await forge(context).merge({
          base: context.branch,
          headSha: candidate.headSha,
          number: review.number,
        });
        // The provider may complete asynchronously. Verification reads the exact merge later.
        return { submitted: true, task: record };
      }
      if ((context.settings.integration?.requiredChecks?.length ?? 0) > 0) {
        const ci = await forge(context).verifyCi(candidate.headSha);
        ensure(ci.state === "passed", "project-candidate-checks-unverified");
      }
      refresh(context, context.branch, true);
      projectCandidate(context.git, context.layout.root, {
        baseSha: candidate.baseSha,
        headSha: candidate.headSha,
        remoteRef: context.target,
      });
      if (context.layout.externalRoot === undefined) {
        checkSharedCandidate(context, store, record.id);
      } else {
        requireTaskReview(
          context,
          values,
          actor.role,
          record,
          candidate.baseSha,
          candidate.headSha,
        );
      }
      git(
        context,
        [
          "push",
          ...(context.layout.externalRoot === undefined
            ? []
            : ["--no-follow-tags", "--recurse-submodules=no"]),
          "--",
          context.remote,
          `${candidate.headSha}:refs/heads/${context.branch}`,
        ],
        "project-push-unverified",
      );
      return { submitted: true, task: record };
    });
  },
  1,
);

export const taskVerify = task(
  "task verify",
  TASK_VERIFY_OPTIONS,
  (context, values, [id]) =>
    mutate(context, values, id!, "owner", async (store, actor) => {
      const record = exactTask(store, id!);
      if (record.state === "landed") {
        return { duplicate: true, task: record };
      }
      const candidate = candidateOf(record);
      originalTarget(context, candidate);
      let review: Review | undefined;
      if (candidate.review === "pr") {
        review = await readLinkedReview(context, record, candidate);
        ensure(review.state === "merged" && review.mergeSha !== null, "project-review-not-merged");
      }
      if (candidate.review === "chat") {
        exactApproval(record, candidate);
      }
      refresh(context);
      const proof = landing(context, candidate, review);
      const merged = mergeProjectTask(store, actor, record.id, candidate.headSha, proof.landedSha);
      if ((context.settings.integration?.requiredChecks?.length ?? 0) > 0) {
        const ci = await forge(context).verifyCi(proof.landedSha, context.branch);
        if (ci.state !== "passed") {
          return { ci, task: merged.task };
        }
        return {
          ci,
          ...landProjectTask(
            store,
            actor,
            record.id,
            candidate.headSha,
            proof.landedSha,
            `ci:${ci.sha}`,
          ),
        };
      }
      const evidence = text(values, "evidence");
      return evidence === undefined
        ? merged
        : landProjectTask(store, actor, record.id, candidate.headSha, proof.landedSha, evidence);
    }),
  1,
);
