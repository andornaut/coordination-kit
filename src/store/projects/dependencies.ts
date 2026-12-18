import type { Store } from "../db.ts";
import { type Actor, ensure, ReasonedStoreError } from "../types.ts";
import { workText } from "../work-records/work.ts";
import {
  appendProjectTaskTransition,
  assertProjectTaskActor,
  type ClosedProjectTaskState,
  type DependencyLookup,
  duplicateProjectTask,
  isClosedProjectTask,
  PROJECT_TASK_DISPOSITIONS,
  QUALIFIED_TASK,
  requireProjectTask,
} from "./tasks.ts";

interface TaskClosure {
  readonly reason: string;
  readonly state: ClosedProjectTaskState;
}

interface DependencyReplacement {
  readonly dependency: string;
  readonly replacement: string;
}

/** The command verifies that a ready candidate is unmerged. */
export function closeProjectTask(store: Store, actor: Actor, id: string, input: TaskClosure) {
  assertProjectTaskActor(actor);
  const reason = workText(input.reason, "invalid-app-task-closure-reason");
  ensure(isClosedProjectTask(input.state), "invalid-app-task-closure-state");
  return store.transaction(() => {
    const task = requireProjectTask(store.index, id);
    if (task.closure !== undefined) {
      ensure(
        task.state === input.state && task.closure.reason === reason,
        "app-task-closure-conflict",
      );
      return duplicateProjectTask(task);
    }
    if (input.state === "declined") {
      ensure(task.state === "proposed", "app-task-not-proposed");
    } else {
      if (task.state === "proposed") {
        throw new ReasonedStoreError("app-task-not-cancellable", "use --as declined");
      }
      ensure(
        task.mergedSha === null &&
          (task.state === "approved" || task.state === "in-progress" || task.state === "ready"),
        "app-task-not-cancellable",
      );
    }
    return appendProjectTaskTransition(store, actor, PROJECT_TASK_DISPOSITIONS.closed, task, {
      reason,
      state: input.state,
    });
  });
}

function assertAcyclicReplacement(store: Store, id: string, replacement: string): void {
  // A Set visits newly added dependencies once, including when stored edges converge.
  const pending = new Set([replacement]);
  for (const dependency of pending) {
    ensure(dependency !== id, "app-task-dependency-cycle");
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
  const { dependency, replacement } = input;
  const target = (ref: string) => {
    const found =
      lookup?.(ref) ?? (QUALIFIED_TASK.test(ref) ? null : requireProjectTask(store.index, ref));
    ensure(found, "app-task-dependency-unavailable");
    return found;
  };
  return store.transaction(() => {
    const task = requireProjectTask(store.index, id);
    const previous = task.dependencyReplacements?.find((entry) => entry.dependency === dependency);
    if (previous !== undefined) {
      ensure(previous.replacement === replacement, "app-task-dependency-replacement-conflict");
      return duplicateProjectTask(task);
    }
    ensure(
      task.start === null && (task.state === "proposed" || task.state === "approved"),
      "app-task-dependencies-immutable",
    );
    ensure(task.dependsOn.includes(dependency), "app-task-dependency-not-declared");
    ensure(isClosedProjectTask(target(dependency).state), "app-task-dependency-not-closed");
    ensure(!task.dependsOn.includes(replacement), "duplicate-app-task-dependency");
    ensure(!isClosedProjectTask(target(replacement).state), "app-task-replacement-closed");
    assertAcyclicReplacement(store, id, replacement);
    const dependsOn = task.dependsOn
      .map((current) => (current === dependency ? replacement : current))
      .sort();
    return appendProjectTaskTransition(
      store,
      actor,
      PROJECT_TASK_DISPOSITIONS.dependencyReplaced,
      task,
      { dependency, dependsOn, replacement },
      dependency,
    );
  });
}
