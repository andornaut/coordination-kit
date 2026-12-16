import type { Store } from "../db.ts";
import { type Actor, ensure, ReasonedStoreError } from "../types.ts";
import { workText } from "../work-records/work.ts";
import {
  appendProjectTaskTransition,
  assertProjectTaskActor,
  checkProjectTaskApproval,
  type ClosedProjectTaskState,
  type DependencyLookup,
  duplicateProjectTask,
  isClosedProjectTask,
  PROJECT_TASK_DISPOSITIONS,
  type ProjectApproval,
  QUALIFIED_TASK,
  requireProjectTask,
  sameProjectTaskApproval,
} from "./tasks.ts";

interface TaskClosure {
  readonly approval?: ProjectApproval;
  readonly reason: string;
  readonly state: ClosedProjectTaskState;
}

interface DependencyReplacement {
  readonly approval: ProjectApproval;
  readonly dependency: string;
  readonly replacement: string;
}

function checkedDecision(input: ProjectApproval) {
  ensure(input.kind === "user-decision", "invalid-project-approval-kind");
  return checkProjectTaskApproval(input);
}

/** The command verifies that a ready candidate is unmerged. */
export function closeProjectTask(store: Store, actor: Actor, id: string, input: TaskClosure) {
  assertProjectTaskActor(actor);
  const approval = input.approval === undefined ? undefined : checkedDecision(input.approval);
  const reason = workText(input.reason, "invalid-project-task-closure-reason");
  ensure(isClosedProjectTask(input.state), "invalid-project-task-closure-state");
  return store.transaction(() => {
    const task = requireProjectTask(store.index, id);
    if (task.closure !== undefined) {
      ensure(
        task.state === input.state &&
          task.closure.reason === reason &&
          task.closure.kind === input.approval?.kind &&
          task.closure.ref === input.approval?.ref,
        "project-task-closure-conflict",
      );
      return duplicateProjectTask(task);
    }
    if (input.state === "declined") {
      ensure(task.state === "proposed", "project-task-not-proposed");
    } else {
      if (task.state === "proposed") {
        throw new ReasonedStoreError("project-task-not-cancellable", "use --as declined");
      }
      ensure(
        task.mergedSha === null &&
          (task.state === "approved" || task.state === "in-progress" || task.state === "ready"),
        "project-task-not-cancellable",
      );
    }
    return appendProjectTaskTransition(store, actor, PROJECT_TASK_DISPOSITIONS.closed, task, {
      ...(approval === undefined ? {} : { approval }),
      reason,
      state: input.state,
    });
  });
}

function assertAcyclicReplacement(store: Store, id: string, replacement: string): void {
  // A Set visits newly added dependencies once, including when stored edges converge.
  const pending = new Set([replacement]);
  for (const dependency of pending) {
    ensure(dependency !== id, "project-task-dependency-cycle");
    if (QUALIFIED_TASK.test(dependency)) {
      continue;
    }
    for (const child of requireProjectTask(store.index, dependency).dependsOn) {
      pending.add(child);
    }
  }
}

/** An explicit replacement transfers the start requirement to the new task. */
export function replaceProjectDependency(
  store: Store,
  actor: Actor,
  id: string,
  input: DependencyReplacement,
  lookup?: DependencyLookup,
) {
  assertProjectTaskActor(actor);
  const approval = checkedDecision(input.approval);
  const { dependency, replacement } = input;
  const target = (ref: string) => {
    if (!QUALIFIED_TASK.test(ref)) {
      return requireProjectTask(store.index, ref);
    }
    const external = lookup?.(ref);
    ensure(external, "project-task-dependency-unavailable");
    return external;
  };
  return store.transaction(() => {
    const task = requireProjectTask(store.index, id);
    const previous = task.dependencyReplacements?.find((entry) => entry.dependency === dependency);
    if (previous !== undefined) {
      ensure(
        previous.replacement === replacement && sameProjectTaskApproval(previous, input.approval),
        "project-task-dependency-replacement-conflict",
      );
      return duplicateProjectTask(task);
    }
    ensure(
      task.start === null && (task.state === "proposed" || task.state === "approved"),
      "project-task-dependencies-immutable",
    );
    ensure(task.dependsOn.includes(dependency), "project-task-dependency-not-declared");
    ensure(isClosedProjectTask(target(dependency).state), "project-task-dependency-not-closed");
    ensure(!task.dependsOn.includes(replacement), "duplicate-project-task-dependency");
    ensure(!isClosedProjectTask(target(replacement).state), "project-task-replacement-closed");
    assertAcyclicReplacement(store, id, replacement);
    const dependsOn = task.dependsOn
      .map((current) => (current === dependency ? replacement : current))
      .sort();
    return appendProjectTaskTransition(
      store,
      actor,
      PROJECT_TASK_DISPOSITIONS.dependencyReplaced,
      task,
      { approval, dependency, dependsOn, replacement },
      dependency,
    );
  });
}
