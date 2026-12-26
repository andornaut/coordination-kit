// Root metadata for a two-phase Pi Roam session. Legacy sessions are unsupported.
// A present value must validate, and a validation failure is never absence.

import {
  admin,
  checkValue,
  type Context,
  type Ctx,
  type IdOf,
  idOf,
  method,
  nul,
  obj,
  type PiRoamPrincipal,
  type Principal,
  type Static,
  str,
  ThingsList,
  viewer,
  withTicks,
  type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { ModelChoiceOrNull } from "@earendil-works/pi-roam/v1/sessions";

import {
  assertActive,
  requireLiveState,
  withCurrentWatch,
  withLiveReference,
  withOperation,
} from "./currentWatch.ts";
import { coordinationKitPlugin } from "./plugin.ts";
import { canonicalWorkspaceRoot } from "./root.ts";

/** The only fields stored for a session's Coordination Kit root. */
export const CoordinationRoot = obj({
  model: ModelChoiceOrNull,
  workspaceRoot: str(),
});

/** The only fields stored for a session's Coordination Kit root. */
export type CoordinationRoot = Static<typeof CoordinationRoot>;

const messages = coordinationKitPlugin.messages({
  en: {
    tickManage: "Complete Coordination Kit creation",
    tickRead: "Read the Coordination Kit root",
  },
});

/** The name socket code gives the one root thing in a two-phase session. */
export const CoordinationRootName = "Coordination Kit root";

/** A session's root metadata, made only by trusted server code. */
export const CoordinationRootKind = coordinationKitPlugin.thing("root", {
  input: CoordinationRoot,
  methods: {
    markEnabled: method(obj({ model: ModelChoice }), nul()),
  },
  placeAtLeast: admin,
  state: {
    model: ModelChoiceOrNull,
    workspaceRoot: str(),
  },
  ticks: {
    manage: {
      atLeast: admin,
      gives: ["read", "markEnabled"],
      label: messages.message("tickManage"),
    },
    read: {
      atLeast: viewer,
      gives: ["workspaceRoot", "model"],
      label: messages.message("tickRead"),
    },
  },
  version: 1,
});

/** A root thing's id. */
export type CoordinationRootId = IdOf<typeof CoordinationRootKind>;

/** A root thing's id as a schema. */
export const CoordinationRootId = str<CoordinationRootId>();

/** The stored value of a root thing, retired with that thing. */
export const CoordinationRootValue = coordinationKitPlugin.thingValue(
  CoordinationRootKind,
  "root-value",
  {
    // A live thing never keeps this sentinel: making writes a validated value.
    empty: { model: null, workspaceRoot: "" },
    schema: CoordinationRoot,
    version: 1,
  },
);

/** Check the schema and reject the empty sentinel without filesystem I/O. */
export function validateCoordinationRootShape(value: unknown): CoordinationRoot {
  const problem = checkValue(CoordinationRoot, value);
  if (problem !== undefined) {
    throw new Error(`invalid Coordination Kit root metadata: ${problem}`);
  }
  const root = value as CoordinationRoot;
  if (root.workspaceRoot === "") {
    throw new Error("Coordination Kit root metadata is empty");
  }
  return { model: root.model, workspaceRoot: root.workspaceRoot };
}

/**
 * Check the shape and canonical root of VALUE, returning only its two fields.
 * Filesystem and configuration errors propagate. Null is a valid model here:
 * the socket checks it against AgentKind when deciding whether creation ended.
 */
export function validateCoordinationRoot(value: unknown): CoordinationRoot {
  const root = validateCoordinationRootShape(value);
  return {
    model: root.model,
    workspaceRoot: canonicalWorkspaceRoot(root.workspaceRoot),
  };
}

/** The context capabilities used by the root reader, with its principal preserved. */
export type CoordinationContext<P extends PiRoamPrincipal> = Context &
  Pick<Ctx<Principal>, "get"> & {
    readonly principal: P | undefined;
  };

/**
 * Return valid metadata or throw. Legacy sessions are unsupported. The list and
 * both metadata members use first listener values, with live reference and later
 * invalidation checks through validation and cleanup. Empty, incomplete/paged and
 * stale-unknown outcomes throw. Visible rows remain caller-filtered and cannot
 * prove that no hidden second root exists. Exactly one usable visible row is
 * required, and every visible row must pass the present-row checks. The timeout
 * covers helper-owned waits and validation. Ctx.get waiters are deadline-raced, but the lookups
 * themselves retain the caller's context and are not cancelled by the helper timeout.
 */
export async function readCoordinationRoot<P extends PiRoamPrincipal>(
  ctx: CoordinationContext<P>,
  session: WorkspaceId,
  timeoutMs = 60_000,
): Promise<CoordinationRoot> {
  const label = "Coordination Kit root list";
  return withOperation(ctx, { label, timeoutMs }, async (operation) => {
    const things = await ctx.get(ThingsList, {
      from: "here",
      kind: CoordinationRootKind.name,
      workspace: session,
    });
    assertActive(operation, label);
    requireLiveState(label, things.state.value);
    return withCurrentWatch(
      (child) => things.list.watch(child),
      operation.context,
      { label, reference: things.state, timeoutMs },
      async (list, listContext) => {
        const current = list.value;
        list.assertCurrent();
        // A page is not an existence proof, even when its visible rows look valid.
        if (current.moreAfter !== false) {
          throw new Error(
            "Coordination Kit root metadata list is incomplete or paged; legacy sessions are unsupported",
          );
        }
        const rows = current.rows;
        if (rows.length === 0) {
          throw new Error(
            "Coordination Kit root metadata is absent or unreadable; legacy sessions are unsupported",
          );
        }
        if (rows.length !== 1) {
          throw new Error("a session must have exactly one usable visible Coordination Kit root");
        }
        const row = rows[0]!;
        if (row.hidden) {
          throw new Error("Coordination Kit root metadata is hidden");
        }
        if (row.name !== CoordinationRootName) {
          throw new Error("Coordination Kit root metadata has the wrong name");
        }
        if (!row.available || !row.letIn || row.blocked !== null) {
          throw new Error("Coordination Kit root metadata is unavailable");
        }
        const thing = idOf(CoordinationRootKind, row);
        if (thing === undefined) {
          throw new Error("Coordination Kit root metadata has the wrong kind");
        }
        list.assertCurrent();
        const reference = await ctx.get(CoordinationRootKind.contract, {
          thing,
          workspace: session,
        });
        list.assertCurrent();
        return withLiveReference(
          reference.state,
          listContext,
          { label: "Coordination Kit root metadata", timeoutMs },
          async (live, rootContext) => {
            const read = withTicks(reference, "read");
            if (read === undefined) {
              throw new Error("Coordination Kit root metadata is not readable");
            }
            live.assertCurrent();
            return withCurrentWatch(
              (child) => read.workspaceRoot.watch(child),
              rootContext,
              { label: "Coordination Kit root workspaceRoot", timeoutMs },
              async (workspace, workspaceContext) =>
                withCurrentWatch(
                  (child) => read.model.watch(child),
                  workspaceContext,
                  { label: "Coordination Kit root model", timeoutMs },
                  async (model) => {
                    workspace.assertCurrent();
                    model.assertCurrent();
                    live.assertCurrent();
                    list.assertCurrent();
                    const metadata = validateCoordinationRoot({
                      model: model.value,
                      workspaceRoot: workspace.value,
                    });
                    workspace.assertCurrent();
                    model.assertCurrent();
                    live.assertCurrent();
                    list.assertCurrent();
                    return metadata;
                  },
                ),
            );
          },
        );
      },
    );
  });
}

/** Whether two optional model choices have exactly the same fields. */
export function sameCoordinationRootModel(
  left: CoordinationRoot["model"],
  right: CoordinationRoot["model"],
): boolean {
  if (left === null || right === null) {
    return left === right;
  }
  return (
    left.provider === right.provider &&
    left.model === right.model &&
    left.thinking === right.thinking
  );
}
