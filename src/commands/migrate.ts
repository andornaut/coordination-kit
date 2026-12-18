// `migrate`: convert a configuration to the form Coordination Kit 21 reads. Each `renamed` entry is
// applied through the same rewrite as `rename` (a journal record, the registry, the handoff
// checkpoints and the work files' `owner`) and removed, and each AI reviewer `skill:
// "global:NAME"` becomes `"NAME"`. Everything is checked before anything is written; a second run
// changes nothing.
// CLEANUP (added 2026-12-18): remove once every configuration has been migrated to Coordination
// Kit 21.
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { OPERATOR } from "../core/address.ts";
import type { Handler } from "../core/cli/io.ts";
import { CONFIG_FILE_NAME, validateConfig } from "../core/configuration/config.ts";
import { type Layout, rootApp } from "../core/configuration/layout.ts";
import { writeDurable } from "../core/files/durable.ts";
import { holdLock } from "../core/files/lock.ts";
import { systemGit } from "../core/git.ts";
import { isObject } from "../core/validate.ts";
import { optionalRegistry, type StoreServiceContext, withStore } from "../store/context.ts";
import { renamedKey, type RenameStep } from "../store/renames.ts";
import { identifyCaller, OPERATOR_ACTOR, sessionOf } from "../store/sessions/identity.ts";
import { type Actor, ReasonedStoreError, StoreError } from "../store/types.ts";
import { listApps } from "../work/apps.ts";
import {
  handoffMove,
  ownerEdits,
  recordRename,
  renameRegistryKeys,
  writeOwnerEdits,
} from "./rename.ts";
import { storeVerb } from "./store/context.ts";

export const MIGRATE_OPTIONS = {} as const;

/** A global skill name the slug form can carry: no `/` or `.`. */
const SLUG = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;
const GLOBAL_SKILL = /("skill"\s*:\s*)"global:([^"\\]*)"/gu;

function unresolved(reason: string): never {
  throw new ReasonedStoreError("migrate-unresolved", reason);
}

/** The steps the legacy `renamed` entries record, in the order they were written. */
function legacySteps(layout: Layout): RenameStep[] {
  return Object.entries(layout.config.renamed ?? {}).map(([from, to]) => ({
    from,
    kind: from.includes("/") ? "role" : "app",
    to,
  }));
}

/** One configuration file with its `global:` skills converted. */
interface SkillFile {
  readonly path: string;
  readonly text: string;
  readonly skills: readonly { readonly from: string; readonly to: string }[];
}

/** Convert the `global:NAME` reviewer skills of one configuration text, keeping its layout. */
function convertSkills(path: string, text: string): SkillFile {
  const skills: { from: string; to: string }[] = [];
  const converted = text.replace(GLOBAL_SKILL, (_match, prefix: string, name: string) => {
    if (!SLUG.test(name)) {
      unresolved(`${path}: global skill ${name} has no slug form`);
    }
    skills.push({ from: `global:${name}`, to: name });
    return `${prefix}"${name}"`;
  });
  // Only reviewer skills may change: the parsed result must differ from the original there alone.
  const expected = reviewerSkills(path, text).map((skill) =>
    skill.startsWith("global:") ? skill.slice("global:".length) : skill,
  );
  if (JSON.stringify(reviewerSkills(path, converted)) !== JSON.stringify(expected)) {
    unresolved(`${path}: a global: skill outside a reviewer cannot be converted`);
  }
  return { path, skills, text: converted };
}

function reviewerSkills(path: string, text: string): string[] {
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch {
    return unresolved(`${path} is not valid JSON`);
  }
  const stages = isObject(config) && Array.isArray(config.review) ? config.review : [];
  return stages.flatMap((stage: unknown) =>
    isObject(stage) && Array.isArray(stage.reviewers)
      ? stage.reviewers.flatMap((reviewer: unknown) =>
          isObject(reviewer) && typeof reviewer.skill === "string" ? [reviewer.skill] : [],
        )
      : [],
  );
}

/** The configuration files whose reviewers a review reads: the workspace's and each checkout's. */
function configFiles(context: StoreServiceContext): string[] {
  const { layout } = context;
  const real = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return null;
    }
  };
  const files = new Set([real(layout.configFile) ?? layout.configFile]);
  for (const app of listApps(systemGit(context.env), layout)) {
    const file = app.checkout === null ? null : real(join(app.checkout, CONFIG_FILE_NAME));
    if (file !== null) {
      files.add(file);
    }
  }
  return [...files];
}

/** Only the operator or a session of the root app may migrate. */
function authorize(context: StoreServiceContext): Actor {
  const registry = optionalRegistry(context);
  if (registry === undefined) {
    if (sessionOf(context.env) !== null) {
      throw new StoreError("caller-unbound");
    }
    return OPERATOR_ACTOR;
  }
  const actor = identifyCaller(registry, context.env);
  const root = rootApp(context.layout);
  const roles = root === null ? [] : context.layout.config.apps[root]!.roles;
  if (actor.role !== OPERATOR && !roles.includes(actor.role ?? "")) {
    throw new ReasonedStoreError(
      "migrate-not-authorized",
      `run as the operator${root === null ? "" : ` or a session of ${root}`}`,
    );
  }
  return actor;
}

export interface MigrateOutput {
  readonly schema: 1;
  readonly config: string;
  /** Whether anything was written. */
  readonly changed: boolean;
  readonly renamed: readonly RenameStep[];
  readonly registry: { readonly revision: number } | null;
  readonly moved: readonly { readonly from: string; readonly to: string }[];
  readonly workFiles: readonly {
    readonly path: string;
    readonly from: string;
    readonly to: string;
  }[];
  readonly skills: readonly { readonly file: string; readonly from: string; readonly to: string }[];
}

/** Apply `migrate` under the journal writer and registry locks. */
export async function migrateConfiguration(context: StoreServiceContext): Promise<MigrateOutput> {
  const { layout } = context;
  const actor = authorize(context);
  const configBytes = readFileSync(layout.configFile);
  const steps = legacySteps(layout);
  const rename = (key: string) => steps.reduce((name, step) => renamedKey(step, name), key);
  const moves = steps.flatMap((step) => {
    try {
      return handoffMove(layout, step);
    } catch (error) {
      if (error instanceof ReasonedStoreError) {
        return unresolved(`handoff checkpoints exist under both ${step.from} and ${step.to}`);
      }
      throw error;
    }
  });
  const targets = moves.map(({ to }) => to);
  const twice = targets.find((path, index) => targets.indexOf(path) !== index);
  if (twice !== undefined) {
    unresolved(`several former names move their handoff checkpoints to ${twice}`);
  }
  const edits = ownerEdits(layout, rename);
  const configPath = realpathSync(layout.configFile);
  const skillFiles = configFiles(context).map((path) =>
    convertSkills(
      path,
      path === configPath ? configBytes.toString("utf8") : readFileSync(path, "utf8"),
    ),
  );
  const raw = JSON.parse(configBytes.toString("utf8")) as Record<string, unknown>;
  const workspace = skillFiles.find(({ path }) => path === configPath)!;
  const parsed = JSON.parse(workspace.text) as Record<string, unknown>;
  delete parsed.renamed;
  const nextConfig = Object.hasOwn(raw, "renamed")
    ? `${JSON.stringify(parsed, null, 2)}\n`
    : workspace.text;
  validateConfig(JSON.parse(nextConfig), layout.configFile);
  return withStore(context, (store) => {
    // The journal records each rename before the configuration drops its entry, so history keeps
    // its current names if the run stops between the two.
    store.transaction(() => {
      for (const step of steps) {
        recordRename(store, actor, step);
      }
    });
    return store.transaction(() => {
      if (!lstatSync(layout.varDir, { throwIfNoEntry: false })) {
        mkdirSync(layout.varDir, { mode: 0o700 });
      }
      const lock = holdLock(layout.registryLock, { timeoutSeconds: 30 });
      try {
        if (!readFileSync(layout.configFile).equals(configBytes)) {
          throw new StoreError("config-conflict");
        }
        let registry: { revision: number } | undefined;
        for (const step of steps) {
          registry = renameRegistryKeys(context.clock, layout, undefined, step, lock) ?? registry;
        }
        for (const move of moves) {
          mkdirSync(dirname(move.to), { mode: 0o700, recursive: true });
          renameSync(move.from, move.to);
        }
        writeOwnerEdits(edits);
        const written = (path: string, text: string) =>
          writeDurable(path, text, { mode: lstatSync(path).mode & 0o777 });
        for (const file of skillFiles) {
          if (file.path !== configPath && file.skills.length > 0) {
            written(file.path, file.text);
          }
        }
        if (nextConfig !== configBytes.toString("utf8")) {
          written(layout.configFile, nextConfig);
        }
        const skills = skillFiles.flatMap(({ path, skills: converted }) =>
          converted.map((skill) => ({ file: path, ...skill })),
        );
        return {
          changed: steps.length > 0 || skills.length > 0,
          config: resolve(layout.configFile),
          moved: moves,
          registry: registry === undefined ? null : { revision: registry.revision },
          renamed: steps,
          schema: 1 as const,
          skills,
          workFiles: edits.map(({ from, path, to }) => ({ from, path, to })),
        };
      } finally {
        lock.release();
      }
    });
  });
}

/** `migrate`. */
export const migrate: Handler = storeVerb(
  "migrate",
  MIGRATE_OPTIONS,
  (context) => migrateConfiguration(context),
  0,
);
