// `init` of a workspace of several projects, and what its checkouts need.
import { realpathSync } from "node:fs";

import { command } from "../../core/cli/command.ts";
import { EXIT_OK, type Io, print } from "../../core/cli/io.ts";
import { type Layout, loadLayout, singleProjectSettings } from "../../core/configuration/layout.ts";
import { type GitRunner, systemGit } from "../../core/git.ts";
import { readRegistry } from "../../registry/store.ts";
import type { StoreServiceContext } from "../../store/context.ts";
import { ReasonedStoreError } from "../../store/types.ts";
import { applyCheckout, checkoutFiles, checkoutPlan, workspaceCheckouts } from "./checkouts.ts";
import { type File, initWorkspaceText, writtenPaths } from "./initText.ts";
import { type InitPorts, lastingEntry, pinning } from "./pin.ts";
import { CONFIG_CHANGED, withInitLock } from "./scaffold.ts";

/** The plan of each checkout, and the projects whose checkout cannot be read. */
function workspacePlans(git: GitRunner, layout: Pick<Layout, "config" | "root">) {
  const root = realpathSync(layout.root);
  const { checkouts, unavailable } = workspaceCheckouts(git, layout);
  return {
    plans: checkouts.map(({ folder, projects }) => ({
      plan: checkoutPlan(git, folder, root),
      projects,
    })),
    unavailable,
  };
}

/**
 * Plan the checkouts of the workspace as `config` has it, which refuses, and return their writer.
 * It returns what it did with each file, without those that were right already.
 */
export function planCheckouts(
  { env, layout }: Pick<StoreServiceContext, "env" | "layout">,
  config: Layout["config"],
): () => File[] {
  const { plans } = workspacePlans(systemGit(env), { config, root: layout.root });
  return () => {
    plans.forEach(({ plan }) => applyCheckout(plan));
    return plans
      .flatMap(({ plan }) => checkoutFiles(plan))
      .filter(({ action }) => action !== "preserve");
  };
}

/**
 * `init` on a workspace of several projects: the configuration stays as it is, and the root and
 * each project checkout get their exclude lines and links.
 */
export function initWorkspace(io: Io, git: GitRunner, repo: string, ports: InitPorts): number {
  workspacePlans(git, loadLayout(repo));
  // Refuse known conflicts before creating the lock. The call under it re-reads pin state.
  pinning(io, git, repo, ports);
  return withInitLock(repo, () => {
    const layout = loadLayout(repo);
    if (singleProjectSettings(layout) !== undefined) {
      throw new ReasonedStoreError("init-config-conflict", CONFIG_CHANGED);
    }
    const { revision } = readRegistry(layout);
    const kit = pinning(io, git, repo, ports)();
    const { plans, unavailable } = workspacePlans(git, layout);
    plans.forEach(({ plan }) => applyCheckout(plan));
    print(
      io,
      {
        checkouts: plans.map(({ plan: { folder, link, localExclude }, projects }) => ({
          folder,
          link,
          localExclude,
          projects,
        })),
        commit: writtenPaths(kit?.files ?? []),
        configFile: layout.configFile,
        duplicate: true,
        join: command(lastingEntry(repo, io.entry), repo, "session join PROJECT"),
        kit,
        projects: Object.keys(layout.config.projects),
        registryFile: layout.registryFile,
        revision,
        schema: 2,
        unavailable,
      },
      initWorkspaceText,
    );
    return EXIT_OK;
  });
}
