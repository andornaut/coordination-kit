// The workspace that a command uses, for every command and for completion: the current one, unless the
// command names something that only another one has, or is about the calling session.
import { parseArgs } from "node:util";

import { claudeProjectsDir } from "../adapters/claude/lineage.ts";
import { slugProblem } from "../core/address.ts";
import type { Place } from "../core/cli/root.ts";
import type { CommandSpec } from "../core/cli/usage.ts";
import { hasProject, isUnreadable, workspaceRoots } from "../core/configuration/findWorkspace.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { readRegistry } from "../registry/store.ts";
import { clearedClaudeSession } from "../store/context.ts";
import { Store } from "../store/db.ts";
import { questionRow } from "../store/decisions/questions.ts";
import { messageRow } from "../store/messages/messages.ts";
import { callerUnbound, identifyCaller, sessionOf } from "../store/sessions/identity.ts";
import { DetailedStoreError, ReasonedStoreError, reasonLine, StoreError } from "../store/types.ts";
import { projectNowhere, unreadableNote, workspaceNamed } from "./namedWorkspace.ts";
import { type Command, SPECS } from "./spec.ts";

/**
 * How a command that names no project finds its workspace. `current` needs the current one. `session` takes
 * the one that the calling session belongs to, `message` and `question` the one that has the ID, each
 * after the current one. `every` reports on every workspace outside one. `any` runs outside one too.
 */
type Rule = "any" | "current" | "every" | "message" | "question" | "session";

/** The rules of the commands that differ from `current`. */
const RULES: Readonly<Partial<Record<Command, Rule>>> = {
  "completion bash": "any",
  "completion suggest": "any",
  "harness extension": "any",
  "instructions list": "any",
  "instructions show": "any",
  "msg close": "message",
  "msg list": "session",
  "msg show": "message",
  "question answer": "question",
  "question cancel": "question",
  "question open": "session",
  "service run": "any",
  "service show": "any",
  "service unit": "any",
  "session join": "session",
  "session list": "every",
  "session remove": "session",
  status: "every",
  "work drop": "session",
  "work list": "every",
  "work take": "session",
};
export const ruleOf = (command: Command): Rule => RULES[command] ?? "current";

/** The commands of a `session` rule that a plain shell may run too. */
const FOR_OPERATOR: readonly Command[] = ["work drop", "work take"];

/** The workspace of a command. */
export interface Found {
  /** The folder of the workspace, or outside one the working directory. */
  readonly root: string;
  /** Outside a workspace, the refusal of a command that needs one. */
  readonly outside?: () => Error;
  /** Outside a workspace, the known ones, each of which the command reports on. */
  readonly several?: readonly string[];
}

/** A positional argument that starts with a project ID, alone or before `/ROLE` or `:WORK_ID`. */
export const NAMES_PROJECT = /^\[?(?:ADDRESS|PROJECT|WORK)\b/u;

/** The positional arguments; none for bad arguments, which the command reports. */
function positionalsOf({ options }: CommandSpec, args: readonly string[]): readonly string[] {
  try {
    return parseArgs({ allowPositionals: true, args: [...args], options }).positionals;
  } catch {
    return [];
  }
}

/** The project that the first positional argument of a command names, or null. */
function namedProject({ forms }: CommandSpec, [first = ""]: readonly string[]): string | null {
  if (!forms.some((form) => form.some((token) => NAMES_PROJECT.test(token)))) {
    return null;
  }
  // A work ID alone is of the project of the working directory.
  const work = forms.some((form) => form.some((token) => /^\[?WORK\b/u.test(token)));
  const project = first.split(/[/:]/u)[0]!;
  return slugProblem(project) !== null || (work && !first.includes(":")) ? null : project;
}

/** Whether the workspace at `root` has the calling session. It changes nothing, also after a /clear. */
function hasCaller(root: string, env: NodeJS.ProcessEnv): boolean {
  const layout = loadLayout(root);
  const session = sessionOf(env, layout);
  if (session === null) {
    return false;
  }
  const registry = readRegistry(layout);
  if (session.harness === "claude") {
    const { conversation } = session;
    const found = clearedClaudeSession(registry, claudeProjectsDir(env), conversation, false);
    return found !== undefined;
  }
  try {
    identifyCaller(registry, env, layout, session);
    return true;
  } catch {
    return false;
  }
}

/** The IDs among `ids` of messages or questions that the store of the workspace at `root` has. */
function idsIn(root: string, rule: "message" | "question", ids: readonly string[]): string[] {
  const store = Store.readLayout(loadLayout(root));
  const row = rule === "message" ? messageRow : questionRow;
  try {
    return store === null ? [] : ids.filter((id) => row(store, id) !== undefined);
  } finally {
    store?.close();
  }
}

/** What `read` says, or `without` for a workspace that cannot be read. */
function attempt<T>(read: () => T, without: T): T {
  try {
    return read();
  } catch {
    return without;
  }
}

/** The one workspace that has the messages or questions `ids`, or null when none has any. */
function workspaceWithIds(
  own: string | null,
  rule: "message" | "question",
  ids: readonly string[],
): string | null {
  // The command reports a current workspace that cannot be read.
  const here = own === null ? [] : attempt(() => idsIn(own, rule, ids), [...ids]);
  if (here.length === ids.length) {
    return own;
  }
  const rest = ids.filter((id) => !here.includes(id));
  const others = workspaceRoots().filter(
    (root) => root !== own && attempt(() => idsIn(root, rule, rest), []).length > 0,
  );
  if (others.length + (here.length > 0 ? 1 : 0) > 1) {
    const [reason, roots] =
      here.length > 0
        ? ["the messages are in several workspaces; close those of one at a time", [own, ...others]]
        : [`several workspaces have the ${rule} ${rest.join(", ")}; name one`, others];
    throw new DetailedStoreError("workspace-ambiguous", reasonLine(`${reason} with --workspace`), {
      workspaces: roots,
    });
  }
  return here.length > 0 ? own : (others[0] ?? null);
}

/** The refusal of a command that needs a workspace, outside one. */
function workspaceRequired({ untrusted }: Place): Error {
  const workspaces = workspaceRoots();
  const reason = [
    "the folder is in no workspace",
    untrusted === undefined
      ? []
      : `${untrusted} counts below it once a command ran in that folder itself`,
    workspaces.length === 0
      ? "to make one, run init in a repository"
      : "go to one, or name it with --workspace",
  ].flat();
  return new DetailedStoreError("workspace-required", reasonLine(reason.join("; ")), {
    workspaces,
  });
}

/** Why a command about the calling session finds no workspace. */
function sessionRefusal(env: NodeJS.ProcessEnv): Error {
  try {
    return sessionOf(env) === null ? new StoreError("session-required") : callerUnbound();
  } catch (error) {
    return error as Error;
  }
}

/**
 * The workspace of `command` with `args` at `place`, when none is given. A project, message or question that
 * the current workspace has is of that one; one that it does not have can be of another. A current
 * configuration that cannot be read may have it, so the command stays there and reports that.
 */
export function workspaceFor(
  env: NodeJS.ProcessEnv,
  place: Place,
  command: Command,
  args: readonly string[],
): Found {
  const { folder, root: own } = place;
  const rule = ruleOf(command);
  const outside = () => workspaceRequired(place);
  const stay: Found = own === null ? { outside, root: folder } : { root: own };
  if (rule === "any" || (own !== null && isUnreadable(own))) {
    return stay;
  }
  const spec: CommandSpec = SPECS[command];
  const positionals = positionalsOf(spec, args);
  const project = namedProject(spec, positionals);
  if (project !== null) {
    if (own !== null && hasProject(own, project)) {
      return stay;
    }
    const found = workspaceNamed(project);
    if (found === null && own === null) {
      throw projectNowhere("project-unknown", project);
    }
    return found === null ? stay : { root: found };
  }
  if (rule === "every" && own === null) {
    const several = workspaceRoots();
    return several.length === 0 ? stay : { ...stay, several };
  }
  if (rule === "session") {
    if (own !== null && attempt(() => hasCaller(own, env), true)) {
      return stay;
    }
    const found = workspaceRoots().find(
      (root) => root !== own && attempt(() => hasCaller(root, env), false),
    );
    if (found !== undefined) {
      return { root: found };
    }
    return own !== null || FOR_OPERATOR.includes(command)
      ? stay
      : { outside: () => sessionRefusal(env), root: folder };
  }
  if ((rule === "message" || rule === "question") && positionals.length > 0) {
    const ids = [...new Set(rule === "question" ? positionals.slice(0, 1) : positionals)];
    const found = workspaceWithIds(own, rule, ids);
    if (found !== null) {
      return { root: found };
    }
    const reason = [`no workspace has it: ${ids.join(", ")}`, unreadableNote() ?? []].flat();
    return own === null
      ? {
          outside: () => new ReasonedStoreError(`${rule}-unknown`, reasonLine(reason.join("; "))),
          root: folder,
        }
      : stay;
  }
  return stay;
}
