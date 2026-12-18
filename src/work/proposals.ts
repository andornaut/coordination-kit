// Proposals recorded in the store before Coordination Kit 21, when `work propose` created items
// without a work file. They are history: `work list` and `work show` read them, and every other
// verb refuses one with `work-proposal-retired`. A proposal without a recorded candidate whose work
// file is on the app's default branch is a work-file item: the file is authoritative.
import { rootApp } from "../core/configuration/layout.ts";
import { withStore } from "../store/context.ts";
import type { Store } from "../store/db.ts";
import { listProjectTasks, type ProjectTask, readProjectTask } from "../store/projects/tasks.ts";
import { ReasonedStoreError } from "../store/types.ts";
import { legacyProposalApp } from "../store/upgrade.ts";
import type { ItemRef } from "./apps.ts";
import type { WorkContext } from "./context.ts";
import { readMainWorkFile } from "./live.ts";

/** The app a proposal belongs to: its recorded app, else the legacy binding. */
function proposalApp(
  context: Pick<WorkContext, "layout">,
  store: Pick<Store, "eventByKey">,
  proposal: ProjectTask,
): string | null {
  return proposal.app ?? legacyProposalApp(store, rootApp(context.layout));
}

/** The store's proposal for `item`, or null when the store has none for its app. */
export function storedProposal(
  context: Pick<WorkContext, "layout">,
  store: Pick<Store, "eventByKey" | "index">,
  item: ItemRef,
): ProjectTask | null {
  const proposal = readProjectTask(store.index, item.id);
  return proposal !== null && proposalApp(context, store, proposal) === item.app.id
    ? proposal
    : null;
}

/** Whether the proposal recorded a candidate, which kept its kind through merge and landing. */
export function hasCandidate(proposal: Pick<ProjectTask, "state">): boolean {
  return ["ready", "merged", "landed"].includes(proposal.state);
}

/**
 * Whether the work file on the app's default branch replaced `proposal`: the file is a valid work
 * file with the item's ID and the proposal has no recorded candidate, in any other state.
 */
export function replacedProposal(
  context: Pick<WorkContext, "git">,
  item: ItemRef,
  proposal: Pick<ProjectTask, "state">,
): boolean {
  return !hasCandidate(proposal) && readMainWorkFile(context.git, item.app, item.id) !== null;
}

/** The stored proposals of every app, without those a work file on main replaced. */
export function listProposals(
  context: WorkContext,
  store: Store,
): (ProjectTask & { readonly appId: string | null })[] {
  return listProjectTasks(store.index)
    .map((proposal) => ({ ...proposal, appId: proposalApp(context, store, proposal) }))
    .filter((proposal) => {
      const app = context.apps.find(({ id }) => id === proposal.appId);
      return app === undefined || !replacedProposal(context, { app, id: proposal.id }, proposal);
    });
}

/** The proposal `item` names, or null when the store has none or its work file replaced it. */
export function activeProposal(context: WorkContext, item: ItemRef): Promise<ProjectTask | null> {
  return withStore(
    context,
    (store) => {
      const proposal = storedProposal(context, store, item);
      return proposal === null || replacedProposal(context, item, proposal) ? null : proposal;
    },
    { createMissing: false },
  );
}

/** The refusal of every verb but `show` on a proposal. */
export function retiredProposal(): ReasonedStoreError {
  return new ReasonedStoreError(
    "work-proposal-retired",
    "proposals are read only: cancel it with Coordination Kit 20.5.0, or rewrite it as a work file " +
      "with work new and commit it",
  );
}
