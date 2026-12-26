// `init` of a workspace of several projects, and the managed sections of its checkouts.
import { EXIT_OK, type Io, print } from "../../core/cli/io.ts";
import { type Layout, loadLayout, singleProjectSettings } from "../../core/configuration/layout.ts";
import type { GitRunner } from "../../core/git.ts";
import { readRegistry } from "../../registry/store.ts";
import { ReasonedStoreError } from "../../store/types.ts";
import { initWorkspaceText } from "./initText.ts";
import { workspaceFolders } from "./instructions.ts";
import { type InitPorts, lastingEntry, pinning } from "./pin.ts";
import { applyInstructions, CONFIG_CHANGED, instructionsPlan, withInitLock } from "./scaffold.ts";

/**
 * The plans of a workspace's sections, one per folder, and the projects whose checkout cannot be
 * read.
 */
export function workspacePlans(
  git: GitRunner,
  entry: string | undefined,
  layout: Pick<Layout, "config" | "root">,
) {
  const { folders, unavailable } = workspaceFolders(git, layout);
  return {
    plans: folders.map(({ folder, projects, scope }) => ({
      plan: instructionsPlan(git, entry, folder, scope),
      projects,
    })),
    unavailable,
  };
}

/**
 * `init` on a workspace of several projects: the configuration stays as it is, and the root and
 * each project checkout get the managed section under the rules of a single-project root's.
 */
export function initWorkspace(io: Io, git: GitRunner, repo: string, ports: InitPorts): number {
  workspacePlans(git, io.entry, loadLayout(repo));
  const kit = pinning(io, git, repo, ports)();
  return withInitLock(repo, () => {
    const layout = loadLayout(repo);
    if (singleProjectSettings(layout) !== undefined) {
      throw new ReasonedStoreError("init-config-conflict", CONFIG_CHANGED);
    }
    const { revision } = readRegistry(layout);
    const { plans, unavailable } = workspacePlans(git, lastingEntry(repo, io.entry), layout);
    for (const { plan } of plans) {
      applyInstructions(git, plan);
    }
    print(
      io,
      {
        configFile: layout.configFile,
        duplicate: true,
        instructions: plans.map(({ plan, projects }) => ({
          ...plan.instructions,
          link: plan.link === null ? null : { action: plan.link.action, path: plan.link.path },
          localExclude: plan.localExclude,
          projects,
        })),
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
