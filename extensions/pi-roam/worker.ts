// The worker facet: each command of a session's bash tool exports its confirmed Coordination Kit
// root and PI_ROAM_SESSION_ID, the session's ID, which Coordination Kit reads to identify the session.
import {
  type Context,
  contribute,
  defineFacet,
  idOf,
  type PiRoamPrincipal,
  type Reference,
  type RegistryValue,
  ThingsList,
  until,
  withCancel,
  withTicks,
  type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import {
  chord,
  defineExtension,
  hook,
  ToolTask,
  WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import {
  HarnessPlugins,
  HeldThings,
  type Holding,
  type KnownSettings,
  SessionSettings,
} from "@earendil-works/pi-roam/v1/worker/harness";

import {
  type CoordinationContext,
  type CoordinationRoot,
  CoordinationRootKind,
  CoordinationRootName,
  readCoordinationRoot,
  sameCoordinationRootModel,
} from "./contract.ts";
import { type CurrentWatch, withCurrentWatch, withLiveReference } from "./currentWatch.ts";
import { coordinationKitPlugin } from "./plugin.ts";
import { canonicalWorkspaceRoot, shellPrefix } from "./root.ts";

const CONFIRMATION_MS = 60_000;

type Model = NonNullable<CoordinationRoot["model"]>;
type Sources = {
  readonly settings: RegistryValue<SessionSettings | undefined | null>;
  readonly holding: RegistryValue<Holding | undefined | null>;
};
type Authorities = {
  readonly agentModel: Model | null;
  readonly settings: KnownSettings;
};
type Confirmation = {
  readonly assertCurrent: () => void;
  readonly readRootModel: () => Promise<Model | null>;
  readonly readAuthorities: () => Promise<Authorities>;
  readonly finish: (
    root: string,
    command: string,
    confirm: (agent: Model | null, settings: Model | null) => void,
  ) => Promise<string>;
  readonly waitForChange: (
    rootModel: Model | null,
    agentModel: Model | null,
    settings: KnownSettings,
    refuseRootModel: boolean,
  ) => Promise<void>;
};

/** A known, live session's settings, or a useful refusal. */
function checkSettings(value: SessionSettings | undefined | null): KnownSettings {
  if (value === undefined) {
    throw new Error("Coordination Kit session settings are not confirmed");
  }
  if (value === null) {
    throw new Error("Coordination Kit session settings are unavailable");
  }
  if (!value.known) {
    throw new Error("Coordination Kit session ended before its settings were confirmed");
  }
  if (value.ended) {
    throw new Error("Coordination Kit session has ended");
  }
  return value;
}

/** Enabled operation needs one non-null model in both authorities. */
function confirmModel(agent: Model | null, settings: Model | null): void {
  if (agent === null || settings === null) {
    throw new Error("Coordination Kit root requires a confirmed session model");
  }
  if (!sameCoordinationRootModel(agent, settings)) {
    throw new Error("Coordination Kit root AgentKind and SessionSettings models differ");
  }
}

/** Capture the initial enabled model, then refuse every change from it while one authority catches up. */
function confirmEnabledModel(
  agent: Model | null,
  settings: Model | null,
  expected: Model | undefined,
): Model {
  if (agent === null && settings === null) {
    throw new Error("Coordination Kit root requires a confirmed session model");
  }
  const captured = expected ?? agent ?? settings!;
  if (expected === undefined && agent !== null && settings !== null) {
    confirmModel(agent, settings);
  }
  if (
    (agent !== null && !sameCoordinationRootModel(agent, captured)) ||
    (settings !== null && !sameCoordinationRootModel(settings, captured))
  ) {
    throw new Error("Coordination Kit session model changed during enabled confirmation");
  }
  return captured;
}

/** A non-null model different from the pending one is a conflict, not a state to wait out. */
function confirmPendingConflict(actual: Model | null, expected: Model): void {
  if (actual !== null && !sameCoordinationRootModel(actual, expected)) {
    throw new Error("Coordination Kit session model conflicts with pending root creation");
  }
}

/** A confirmed pending model is non-null and matches the model creation stored. */
function confirmPendingModel(actual: Model | null, expected: Model): void {
  if (actual === null) {
    throw new Error("Coordination Kit root creation has no confirmed session model");
  }
  confirmPendingConflict(actual, expected);
}

/** Whether two settings values have the same model and liveness for a model wait. */
function sameSettings(
  left: SessionSettings | undefined | null,
  right: SessionSettings | undefined | null,
): boolean {
  if (left === undefined || right === undefined || left === null || right === null) {
    return left === right;
  }
  if (left.known !== right.known) {
    return false;
  }
  if (!left.known || !right.known) {
    return left.ended === right.ended;
  }
  return left.ended === right.ended && sameCoordinationRootModel(left.model, right.model);
}

function changedMetadata(): never {
  throw new Error("Coordination Kit root metadata changed during confirmation; retry the command");
}

/**
 * Keep one validated list, root reference, workspace root and agent reference current through USE.
 * The list reference is acquired inside the open callback so its acquisition shares the deadline.
 */
async function withConfirmation<R>(
  ctx: CoordinationContext<PiRoamPrincipal>,
  session: WorkspaceId,
  metadata: CoordinationRoot,
  sources: Sources,
  use: (confirmation: Confirmation) => Promise<R>,
): Promise<R> {
  const label = "Coordination Kit root list";
  let things!: Reference<typeof ThingsList>;
  return withCurrentWatch(
    async (child) => {
      things = await ctx.get(ThingsList, {
        from: "here",
        kind: CoordinationRootKind.name,
        workspace: session,
      });
      return things.list.watch(child);
    },
    ctx,
    { label, timeoutMs: CONFIRMATION_MS },
    async (list, listContext) =>
      withLiveReference(
        things.state,
        listContext,
        { label: `${label} state`, timeoutMs: CONFIRMATION_MS },
        async (listLive, listStateContext) => {
          const metadataList = list.value;
          list.assertCurrent();
          listLive.assertCurrent();
          if (metadataList.moreAfter !== false) {
            throw new Error(
              "Coordination Kit root metadata list is incomplete or paged; legacy sessions are unsupported",
            );
          }
          const rows = metadataList.rows;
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
          listLive.assertCurrent();
          const reference = await ctx.get(CoordinationRootKind.contract, {
            thing,
            workspace: session,
          });
          list.assertCurrent();
          listLive.assertCurrent();
          return withLiveReference(
            reference.state,
            listStateContext,
            {
              label: "Coordination Kit root metadata",
              timeoutMs: CONFIRMATION_MS,
            },
            async (rootLive, rootContext) => {
              const read = withTicks(reference, "read");
              if (read === undefined) {
                throw new Error("Coordination Kit root metadata is not readable");
              }
              list.assertCurrent();
              listLive.assertCurrent();
              rootLive.assertCurrent();
              return withCurrentWatch(
                (child) => read.workspaceRoot.watch(child),
                rootContext,
                {
                  label: "Coordination Kit root workspaceRoot",
                  timeoutMs: CONFIRMATION_MS,
                },
                async (workspace, workspaceContext) => {
                  const assertParents = () => {
                    list.assertCurrent();
                    listLive.assertCurrent();
                    rootLive.assertCurrent();
                    workspace.assertCurrent();
                  };
                  assertParents();
                  if (workspace.value !== metadata.workspaceRoot) {
                    changedMetadata();
                  }
                  const holding = await withCurrentWatch(
                    (child) => sources.holding.watch(child),
                    workspaceContext,
                    {
                      label: "Coordination Kit session holding",
                      timeoutMs: CONFIRMATION_MS,
                    },
                    async (current) => {
                      assertParents();
                      const value = current.value;
                      if (value === undefined || value === null) {
                        throw new Error("Coordination Kit session holding is unavailable");
                      }
                      current.assertCurrent();
                      return value;
                    },
                  );
                  assertParents();
                  return withLiveReference(
                    holding.agent.state,
                    workspaceContext,
                    {
                      label: "Coordination Kit session agent",
                      timeoutMs: CONFIRMATION_MS,
                    },
                    async (agentLive, agentContext) => {
                      const assertCurrent = () => {
                        assertParents();
                        agentLive.assertCurrent();
                      };
                      const refuseMetadata = (): never => {
                        assertCurrent();
                        return changedMetadata();
                      };
                      const readRootModel = () =>
                        withCurrentWatch(
                          (child) => read.model.watch(child),
                          workspaceContext,
                          {
                            label: "Coordination Kit root model",
                            timeoutMs: CONFIRMATION_MS,
                          },
                          async (model) => {
                            assertCurrent();
                            model.assertCurrent();
                            const captured = model.value;
                            model.assertCurrent();
                            assertCurrent();
                            return captured;
                          },
                        );
                      const withAuthorities = <R>(
                        useAuthorities: (
                          agent: CurrentWatch<Model | null>,
                          settings: CurrentWatch<SessionSettings | undefined | null>,
                          context: Context,
                        ) => Promise<R>,
                        parent: Context = agentContext,
                      ): Promise<R> =>
                        withCurrentWatch(
                          (child) => holding.agent.model.watch(child),
                          parent,
                          {
                            label: "Coordination Kit AgentKind model",
                            timeoutMs: CONFIRMATION_MS,
                          },
                          async (agent, agentModelContext) =>
                            withCurrentWatch(
                              (child) => sources.settings.watch(child),
                              agentModelContext,
                              {
                                label: "Coordination Kit worker SessionSettings",
                                timeoutMs: CONFIRMATION_MS,
                              },
                              async (settings, settingsContext) => {
                                assertCurrent();
                                agent.assertCurrent();
                                settings.assertCurrent();
                                return useAuthorities(agent, settings, settingsContext);
                              },
                            ),
                        );
                      const readAuthorities = (): Promise<Authorities> =>
                        withAuthorities(async (agent, settings, operationContext) => {
                          operationContext.abortSignal?.throwIfAborted();
                          agent.assertCurrent();
                          settings.assertCurrent();
                          assertCurrent();
                          return {
                            agentModel: agent.value,
                            settings: checkSettings(settings.value),
                          };
                        });
                      const finish = (
                        root: string,
                        command: string,
                        confirm: (agent: Model | null, settings: Model | null) => void,
                      ): Promise<string> =>
                        withCurrentWatch(
                          (child) => read.model.watch(child),
                          agentContext,
                          {
                            label: "Coordination Kit final root model",
                            timeoutMs: CONFIRMATION_MS,
                          },
                          async (rootModel, rootModelContext) => {
                            assertCurrent();
                            rootModel.assertCurrent();
                            if (rootModel.value !== null) {
                              changedMetadata();
                            }
                            return withAuthorities(async (agent, settings, operationContext) => {
                              confirm(agent.value, checkSettings(settings.value).model);
                              rootModel.assertCurrent();
                              agent.assertCurrent();
                              settings.assertCurrent();
                              assertCurrent();
                              const current = await readCoordinationRoot(
                                ctx,
                                session,
                                CONFIRMATION_MS,
                              );
                              rootModel.assertCurrent();
                              agent.assertCurrent();
                              settings.assertCurrent();
                              assertCurrent();
                              operationContext.abortSignal?.throwIfAborted();
                              confirm(agent.value, checkSettings(settings.value).model);
                              if (current.model !== null || current.workspaceRoot !== root) {
                                changedMetadata();
                              }
                              rootModel.assertCurrent();
                              agent.assertCurrent();
                              settings.assertCurrent();
                              assertCurrent();
                              return `${shellPrefix(canonicalWorkspaceRoot(current.workspaceRoot), session)}${command}`;
                            }, rootModelContext);
                          },
                        );
                      const waitForChange = async (
                        rootModel: Model | null,
                        agentModel: Model | null,
                        settings: KnownSettings,
                        refuseRootModel: boolean,
                      ): Promise<void> => {
                        const chordScope = withCancel(agentContext);
                        const settingsScope = withCancel(agentContext);
                        const rootModelWait = until(
                          read.model,
                          (now) => !sameCoordinationRootModel(now, rootModel),
                          chordScope.context,
                        );
                        const waiting = [
                          until(
                            things.list,
                            (now) => now !== metadataList,
                            chordScope.context,
                          ).then(refuseMetadata),
                          until(
                            read.workspaceRoot,
                            (now) => now !== metadata.workspaceRoot,
                            chordScope.context,
                          ).then(refuseMetadata),
                          until(
                            reference.state,
                            (now) => now.kind !== "live",
                            chordScope.context,
                          ).then(refuseMetadata),
                          refuseRootModel ? rootModelWait.then(refuseMetadata) : rootModelWait,
                          until(
                            holding.agent.model,
                            (now) => !sameCoordinationRootModel(now, agentModel),
                            chordScope.context,
                          ),
                          until(
                            sources.settings,
                            (now) => !sameSettings(now, settings),
                            settingsScope.context,
                          ),
                        ];
                        try {
                          await Promise.race(waiting);
                        } finally {
                          chordScope.cancel();
                          settingsScope.cancel();
                          // Late opens stop on arrival. Never-settled opens are not awaited.
                          void Promise.allSettled(waiting);
                        }
                        assertCurrent();
                      };
                      return use({
                        assertCurrent,
                        finish,
                        readAuthorities,
                        readRootModel,
                        waitForChange,
                      });
                    },
                  );
                },
              );
            },
          );
        },
      ),
  );
}

/** Wait for pending creation to enable and for both model authorities to confirm its model. */
async function pendingRoot(
  metadata: CoordinationRoot,
  confirmation: Confirmation,
  command: string,
): Promise<string> {
  const expected = metadata.model;
  if (expected === null) {
    throw new Error("Coordination Kit root creation is not pending");
  }
  for (;;) {
    confirmation.assertCurrent();
    // eslint-disable-next-line no-await-in-loop -- Root metadata precedes the model-authority snapshot.
    const rootModel = await confirmation.readRootModel();
    confirmation.assertCurrent();
    // eslint-disable-next-line no-await-in-loop -- Authorities follow the current root-model capture.
    const { agentModel, settings } = await confirmation.readAuthorities();
    confirmation.assertCurrent();
    confirmPendingConflict(rootModel, expected);
    confirmPendingConflict(agentModel, expected);
    confirmPendingConflict(settings.model, expected);
    if (rootModel === null && agentModel === null && settings.model === null) {
      throw new Error("Coordination Kit root creation has no confirmed session model");
    }
    if (rootModel === null && agentModel !== null && settings.model !== null) {
      return confirmation.finish(metadata.workspaceRoot, command, (agent, settingsModel) => {
        confirmPendingModel(agent, expected);
        confirmPendingModel(settingsModel, expected);
      });
    }
    // eslint-disable-next-line no-await-in-loop -- Each pass resumes after a watched value changes.
    await confirmation.waitForChange(rootModel, agentModel, settings, false);
    confirmation.assertCurrent();
  }
}

/** Confirm an enabled root, waiting when exactly one model authority is still catching up. */
async function enabledRoot(
  root: string,
  confirmation: Confirmation,
  command: string,
): Promise<string> {
  let expected: Model | undefined;
  for (;;) {
    confirmation.assertCurrent();
    // eslint-disable-next-line no-await-in-loop -- Root metadata precedes the model-authority snapshot.
    const rootModel = await confirmation.readRootModel();
    confirmation.assertCurrent();
    if (rootModel !== null) {
      changedMetadata();
    }
    // eslint-disable-next-line no-await-in-loop -- Authorities follow the current root-model capture.
    const { agentModel, settings } = await confirmation.readAuthorities();
    confirmation.assertCurrent();
    expected = confirmEnabledModel(agentModel, settings.model, expected);
    if (agentModel !== null && settings.model !== null) {
      return confirmation.finish(root, command, (agent, settingsModel) => {
        confirmEnabledModel(agent, settingsModel, expected);
        confirmModel(agent, settingsModel);
      });
    }
    // eslint-disable-next-line no-await-in-loop -- Each pass resumes after a watched value changes.
    await confirmation.waitForChange(rootModel, agentModel, settings, true);
    confirmation.assertCurrent();
  }
}

/** Build a bash command only while every authority is current, including immediately before export. */
async function confirmedCommand(
  ctx: CoordinationContext<PiRoamPrincipal>,
  session: WorkspaceId,
  sources: Sources,
  command: string,
): Promise<string> {
  const metadata = await readCoordinationRoot(ctx, session, CONFIRMATION_MS);
  return withConfirmation(ctx, session, metadata, sources, async (confirmation) =>
    metadata.model === null
      ? enabledRoot(metadata.workspaceRoot, confirmation, command)
      : pendingRoot(metadata, confirmation, command),
  );
}

export default defineFacet((host) => {
  contribute(host, coordinationKitPlugin.id("identity"), (self) => {
    const { session } = self.registry(WorkerRuntime).value;
    const settings = self.registry(SessionSettings);
    const holding = self.registry(HeldThings);
    const sources = { holding, settings };
    self.contribute(HarnessPlugins, [
      defineExtension({
        hooks: [
          hook(ToolTask, {
            beforeTool: async (call, _api, context) => {
              if (call.name !== "bash") {
                return undefined;
              }
              const command = await chord(
                (ctx) =>
                  confirmedCommand(
                    ctx,
                    session as WorkspaceId,
                    sources,
                    String(call.arguments.command),
                  ),
                context,
              );
              return {
                arguments: {
                  ...call.arguments,
                  command,
                },
              };
            },
          }),
        ],
        name: coordinationKitPlugin.id("identity"),
      }),
    ]);
  });
});
