// Proposals that `work propose` recorded before Coordination Kit 21, replayed read only from the
// same journal as the inbox. Nothing records new proposal events.
import { SLUG } from "../../core/address.ts";
import type { ProjectionIndex, ProjectionRow } from "../projectionIndex.ts";
import {
  type Actor,
  ensure,
  type JsonObject,
  type Projection,
  ROLE,
  type StoredEvent,
} from "../types.ts";

type ProjectTaskState =
  | "proposed"
  | "approved"
  | "in-progress"
  | "ready"
  | "merged"
  | "landed"
  | "declined"
  | "cancelled";
type ClosedProjectTaskState = Extract<ProjectTaskState, "declined" | "cancelled">;
type ProjectReviewPolicy = "off" | "chat" | "pr";

interface ProjectTaskProposal {
  /** The app the item belongs to; absent on proposals made before Coordination Kit 20. */
  readonly app?: string;
  readonly aiReview?: "required" | "off";
  readonly id: string;
  readonly title: string;
  readonly scope: string;
  readonly owner: string;
  readonly dependsOn?: readonly string[];
}

interface ProjectApproval {
  readonly kind: "user-decision" | "user-message";
  readonly ref: string;
}

type ProjectTaskActor = Actor & { readonly role: string };
type Receipt = { readonly actor: ProjectTaskActor; readonly at: string };
type ApprovalReceipt = ProjectApproval & Receipt;

interface ProjectTaskCandidate {
  readonly baseSha: string;
  readonly headSha: string;
  readonly policySha: string;
  readonly targetPolicySha?: string;
  readonly branch: string;
  readonly summary: string;
  readonly evidence: string;
  readonly review: ProjectReviewPolicy;
}

export interface ProjectTask extends ProjectTaskProposal {
  readonly dependsOn: readonly string[];
  readonly state: ProjectTaskState;
  readonly proposal: Receipt;
  readonly approval: ApprovalReceipt | null;
  readonly start: Receipt | null;
  readonly candidate: ProjectTaskCandidate | null;
  readonly mergedSha: string | null;
  readonly landingEvidence: string | null;
  readonly closure?: Receipt & Partial<ProjectApproval> & { readonly reason: string };
  readonly dependencyReplacements?: readonly (Receipt &
    Partial<ProjectApproval> & {
      readonly dependency: string;
      readonly replacement: string;
    })[];
  readonly updatedAt: string;
}

const TASK_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** A dependency in another app: `APP:WORK_ID`. */
export const QUALIFIED_TASK = new RegExp(`^${SLUG}:${TASK_ID.source.slice(1, -1)}$`);
const EVENT = {
  approved: "project-task.approved",
  closed: "project-task.closed",
  dependencyReplaced: "project-task.dependency-replaced",
  landed: "project-task.landed",
  merged: "project-task.merged",
  proposed: "project-task.proposed",
  ready: "project-task.ready",
  reviewApproved: "project-task.review-approved",
  reviewLinked: "project-task.review-linked",
  started: "project-task.started",
} as const;
export const PROJECT_TASK_KINDS: ReadonlySet<string> = new Set(Object.values(EVENT));

const TASKS = "project_tasks";

function taskRow(row: ProjectionRow): ProjectTask {
  return JSON.parse(row.record as string) as ProjectTask;
}

export function readProjectTask(index: ProjectionIndex, id: string): ProjectTask | null {
  const row = index.get(TASKS, [id]);
  return row === undefined ? null : taskRow(row);
}

export function listProjectTasks(index: ProjectionIndex): ProjectTask[] {
  return index
    .rows(TASKS)
    .map(taskRow)
    .sort((left, right) => (left.id < right.id ? -1 : Number(left.id > right.id)));
}

function requiredTask(index: ProjectionIndex, id: string): ProjectTask {
  ensure(TASK_ID.test(id), "invalid-app-task-id");
  const task = readProjectTask(index, id);
  ensure(task !== null, "app-task-missing");
  return task;
}

function checkActor(actor: Actor): asserts actor is ProjectTaskActor {
  ensure(
    actor.role !== null &&
      ROLE.test(actor.role) &&
      actor.nativeId !== "" &&
      actor.worker === undefined,
    "invalid-app-task-actor",
  );
}

function applyTask(index: ProjectionIndex, event: StoredEvent): void {
  checkActor(event.actor);
  const receipt = { actor: event.actor, at: event.at };
  const id = event.payload.id as string;
  const payload = event.payload;
  if (event.kind === EVENT.proposed) {
    ensure(index.get(TASKS, [id]) === undefined, "app-task-id-conflict");
    const task: ProjectTask = {
      ...(typeof payload.app === "string" ? { app: payload.app } : {}),
      ...(payload.aiReview === undefined
        ? {}
        : { aiReview: payload.aiReview as "required" | "off" }),
      approval: null,
      candidate: null,
      dependsOn: payload.dependsOn as string[],
      id,
      landingEvidence: null,
      mergedSha: null,
      owner: payload.owner as string,
      proposal: receipt,
      scope: payload.scope as string,
      start: null,
      state: "proposed",
      title: payload.title as string,
      updatedAt: event.at,
    };
    index.put(TASKS, [id], { id, record: JSON.stringify(task) });
    return;
  }
  const previous = requiredTask(index, id);
  const patch = taskUpdate(event, previous, receipt);
  const task = { ...previous, ...patch, updatedAt: event.at };
  if (
    typeof payload.sharedReceipt === "string" &&
    (event.kind === EVENT.closed || event.kind === EVENT.landed)
  ) {
    task.candidate = null;
  }
  index.put(TASKS, [id], { id, record: JSON.stringify(task) });
}

function taskUpdate(
  event: StoredEvent,
  previous: ProjectTask,
  receipt: Receipt,
): Partial<ProjectTask> {
  const { kind, payload } = event;
  const approval = (payload.approval ?? {}) as JsonObject;
  const approvalReceipt = {
    ...receipt,
    kind: approval.kind as ProjectApproval["kind"],
    ref: approval.ref as string,
  };
  switch (kind) {
    case EVENT.approved:
      return { approval: approvalReceipt, state: "approved" };
    case EVENT.closed:
      return {
        closure: {
          ...(payload.approval === undefined ? receipt : approvalReceipt),
          reason: payload.reason as string,
        },
        state: payload.state as ClosedProjectTaskState,
      };
    case EVENT.dependencyReplaced:
      return {
        dependencyReplacements: [
          ...(previous.dependencyReplacements ?? []),
          {
            ...(payload.approval === undefined ? receipt : approvalReceipt),
            dependency: payload.dependency as string,
            replacement: payload.replacement as string,
          },
        ],
        dependsOn: payload.dependsOn as string[],
      };
    case EVENT.started:
      return { start: receipt, state: "in-progress" };
    case EVENT.ready:
      return {
        candidate: payload.candidate as unknown as ProjectTaskCandidate,
        landingEvidence: null,
        mergedSha: null,
        state: "ready",
      };
    // A pull request's link and approval belonged to the retired `work pr` and `work merge`.
    case EVENT.merged:
      return { mergedSha: payload.landedSha as string, state: "merged" };
    case EVENT.landed:
      return { landingEvidence: payload.evidence as string, state: "landed" };
    default:
      return {};
  }
}

export const PROJECT_TASKS_PROJECTION: Projection = {
  apply: Object.fromEntries(Object.values(EVENT).map((kind) => [kind, applyTask])),
  tables: [TASKS],
};

export function isClosedProjectTask(state: ProjectTaskState): state is ClosedProjectTaskState {
  return state === "declined" || state === "cancelled";
}
