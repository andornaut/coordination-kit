// `role add PROJECT/NEW`: add a role to a configured project. A project with several roles gets NEW
// in its `roles`. A project with one role gets `roles` of `main` and NEW with `main` as its
// default: its only role becomes `PROJECT/main` through the rename `role rename` applies, except
// that its sessions keep their names and may run, and the markers of its Vibe sessions follow. The
// operator or a session of the project may add, and a rerun finishes an interrupted add while a
// session or a store record is still under `PROJECT`. The new role, and the only one that becomes
// `PROJECT/main`, get placeholder instructions where they have none.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { withVibeMarkers } from "../adapters/vibe/session.ts";
import { parseAddress, splitAddress } from "../core/address.ts";
import { command } from "../core/cli/command.ts";
import type { Handler } from "../core/cli/io.ts";
import { validateConfig, type WorkspaceConfig } from "../core/configuration/config.ts";
import { projectInstructions } from "../core/configuration/instructions.ts";
import type { Layout } from "../core/configuration/layout.ts";
import { writtenRegistry } from "../registry/store.ts";
import { registry as readRegistry, type StoreServiceContext, withStore } from "../store/context.ts";
import type { Store } from "../store/db.ts";
import { ownsProjectionRows, renameRecorded } from "../store/renames.ts";
import { projectUnknown, ReasonedStoreError } from "../store/types.ts";
import { Usage } from "./args.ts";
import { withSettings, withUnchangedConfig, writeConfig } from "./configEdit.ts";
import { authorize, renameNames } from "./rename.ts";
import { roleAddText } from "./sessionText.ts";
import { type File, writtenPaths } from "./setup/initText.ts";
import { lastingEntry } from "./setup/pin.ts";
import { checkoutInstructionsRoot } from "./setup/projects.ts";
import { roleInstructionsPlan, writeRoleInstructions } from "./setup/scaffold.ts";
import { planSections } from "./setup/workspace.ts";
import { storeVerb } from "./store/context.ts";

/** The name the only role of a project takes when the project gets a second role. */
const MAIN = "main";

export interface RoleAddOutput {
  readonly schema: 2;
  /** The address added. */
  readonly address: string;
  /**
   * The former and current key of the project's only role, or null for a project that had several.
   */
  readonly renamed: { readonly from: string; readonly to: string } | null;
  readonly config: string;
  /** The registry revision after the rename of the only role, or null without one. */
  readonly registry: { readonly revision: number } | null;
  /** The role instructions that the add created, and what it did with the managed sections. */
  readonly files: readonly File[];
  /** The changed files that Git tracks. */
  readonly commit: readonly string[];
  readonly next: readonly string[];
  readonly resumed: boolean;
}

/**
 * Plan the instructions of the declared `roles` of `project` in the configuration `next`, which
 * refuses, and return what creates the missing ones. A missing project directory gets none.
 */
function planInstructions(
  { root }: Layout,
  next: Record<string, unknown>,
  project: string,
  roles: readonly string[],
): {
  readonly config: WorkspaceConfig;
  readonly files: readonly File[];
  readonly write: () => void;
} {
  const config = validateConfig(next);
  const plan = existsSync(resolve(root, config.projects[project]!.path))
    ? roleInstructionsPlan(root, config, roles).filter(({ action }) => action === "create")
    : [];
  return {
    config,
    files: plan.map(({ action, path }) => ({ action, path })),
    write: () => writeRoleInstructions(plan),
  };
}

/** The address that the history of `address` reads under now: another one when it is a former name. */
const currentName = (store: Store, address: string) => store.renames()?.address(address) ?? address;

/** Refuse a former name, whose history belongs to another role. */
function refuseFormer(store: Store, address: string): void {
  if (currentName(store, address) !== address) {
    throw new ReasonedStoreError("name-taken", address);
  }
}

/** Apply `role add PROJECT/NEW`. */
async function addRole(context: StoreServiceContext, address: string): Promise<RoleAddOutput> {
  const { layout } = context;
  const { project, role } = parseAddress(address);
  if (role === null) {
    throw new Usage("role add takes PROJECT/NEW");
  }
  if (!Object.hasOwn(layout.config.projects, project)) {
    throw projectUnknown(project);
  }
  const entry = layout.config.projects[project]!;
  const [key, main] = [`${project}/${role}`, `${project}/${MAIN}`];
  const config = resolve(layout.configFile);
  const next = [
    command(
      lastingEntry(layout.root, context.entry),
      layout.root,
      `session start ${key} --harness HARNESS`,
    ),
  ];
  const raw = JSON.parse(readFileSync(layout.configFile, "utf8")) as Record<string, unknown>;
  if (entry.roles.length > 1 && !entry.roles.includes(key)) {
    const configBytes = readFileSync(layout.configFile);
    const names = entry.roles.map((each) => splitAddress(each).role!);
    const settings = { roles: [...names, role] };
    const {
      config: changed,
      files,
      write,
    } = planInstructions(layout, withSettings(raw, project, settings), project, [key]);
    return withStore(context, (store) => {
      const registry = existsSync(layout.registryFile) ? readRegistry(context) : undefined;
      authorize(context, registry, project, [project], "role add");
      refuseFormer(store, key);
      return store.transaction(() =>
        withUnchangedConfig(layout, configBytes, (current) => {
          const writeSections = planSections(context, changed);
          write();
          writeConfig(layout, withSettings(current, project, settings));
          return {
            address: key,
            commit: [config, ...writtenPaths(files)],
            config,
            files: [...files, ...writeSections()],
            next,
            registry: null,
            renamed: null,
            resumed: false,
            schema: 2 as const,
          };
        }),
      );
    });
  }
  // An interrupted add leaves the configuration naming both roles, the journal without the rename
  // of the only role, and a session or a record of the store still under the project's own key.
  const resumed =
    entry.roles.length === 2 &&
    entry.roles[0] === main &&
    entry.roles[1] === key &&
    entry.defaultRole === main;
  if (entry.roles.length > 1 && !resumed) {
    throw new ReasonedStoreError("role-exists", key);
  }
  if (role === MAIN) {
    throw new ReasonedStoreError(
      "role-exists",
      `the only role of ${project} becomes ${main}; choose another name`,
    );
  }
  // The roles of a project at `path` have their instructions there, unless the project's own are
  // elsewhere.
  const settings = {
    defaultRole: MAIN,
    roles: [MAIN, role],
    ...(resumed || projectInstructions(layout.root, layout.config, project) !== null
      ? {}
      : checkoutInstructionsRoot(layout.root, layout.config, entry)),
  };
  const { files, write } = planInstructions(layout, withSettings(raw, project, settings), project, [
    main,
    key,
  ]);
  const step = { from: project, kind: "role" as const, to: main };
  // The marker lock comes first, as in the hooks, which join under it.
  const output = await withVibeMarkers(layout, (renameMarkers) =>
    renameNames(context, {
      applied() {
        write();
        renameMarkers(project, main);
      },
      command: "role add",
      config: (current) => withSettings(current, project, settings),
      plan(store) {
        if (
          resumed &&
          (renameRecorded(store.renameSteps(), step) ||
            !(
              writtenRegistry(layout)?.sessions.some((session) => session.address === project) ===
                true || ownsProjectionRows(store.index, "role", project)
            ))
        ) {
          throw new ReasonedStoreError("role-exists", key);
        }
        // History under a name stays its own, as for a rename. After `role remove` left the project
        // one role, the history of PROJECT/main can be that role's own.
        if (!resumed) {
          if (
            ![main, project].includes(currentName(store, main)) ||
            ownsProjectionRows(store.index, "role", main)
          ) {
            throw new ReasonedStoreError("name-taken", main);
          }
          refuseFormer(store, key);
        }
        return { ...step, keepSessions: true, project, resumed, roles: [step] };
      },
    }),
  );
  return {
    address: key,
    commit: [config, ...writtenPaths(files)],
    config,
    files: [...files, ...output.files],
    next,
    registry: output.registry,
    renamed: { from: project, to: main },
    resumed,
    schema: 2,
  };
}

export const roleAdd: Handler = storeVerb(
  "role add",
  {},
  (context, _values, [address]) => addRole(context, address!),
  roleAddText,
  ["PROJECT/NEW"],
);
