// `completion bash` and `completion suggest`: what a person can type next. Commands, options and
// fixed values come from SPECS; a placeholder says which names of the workspace its value takes.
// It only reads, and a failure gives no suggestions.
import { homedir } from "node:os";

import { parseAddress, resolveRecipient } from "../core/address.ts";
import { EXIT_OK, type Handler, type Io } from "../core/cli/io.ts";
import { currentWorkspace } from "../core/cli/root.ts";
import type { CommandSpec } from "../core/cli/usage.ts";
import { isUnreadable, workspaceRoots } from "../core/configuration/findWorkspace.ts";
import { type Layout, loadLayout, roleAddresses } from "../core/configuration/layout.ts";
import { realpathIfExists } from "../core/files/durable.ts";
import { type GitRunner, localGit } from "../core/git.ts";
import { WORK_ID } from "../core/ids.ts";
import { HARNESSES } from "../registry/schema.ts";
import { Store } from "../store/db.ts";
import { listQuestions } from "../store/decisions/questions.ts";
import { messageRows } from "../store/messages/messages.ts";
import { OPEN_MESSAGE_STATES } from "../store/messages/states.ts";
import { readWorkRecords } from "../store/work-records/work.ts";
import { isClosed, isOpen, parseWorkFile } from "../work/committed.ts";
import { itemWorkFiles } from "../work/itemFiles.ts";
import { listProjects, type Project, projectAt } from "../work/projects.ts";
import type { FrontMatter } from "../workfiles/files.ts";
import { workOwner } from "../workfiles/owner.ts";
import { fail, parseOptions } from "./args.ts";
import { ruleOf, workspaceFor } from "./commandWorkspace.ts";
import { BASH_SCRIPT, FILES } from "./completionScript.ts";
import { RELAY_HARNESSES } from "./harness/extension.ts";
import { NAMES } from "./instructions.ts";
import { NAMES_PROJECT } from "./namedWorkspace.ts";
import {
  type Command,
  commandOf,
  COMMANDS,
  GLOBAL_OPTIONS,
  NOT_BY_HAND,
  SPECS,
  valueOf,
  WORKSPACE_OPTION,
} from "./spec.ts";

/** The roots of the workspaces that suggestions come from. */
interface Workspaces {
  /** The one that the command would use, or null outside one. */
  readonly root: string | null;
  /** The user's others, where the value can name one of them. */
  readonly others: readonly string[];
}

/** What a value is looked up by. */
interface Lookup {
  readonly io: Io;
  /** The value typed so far. */
  readonly word: string;
  /** The positional arguments before it. */
  readonly typed: readonly string[];
  readonly workspaces: () => Workspaces;
}

type Source = (lookup: Lookup) => readonly string[];

const nothing: Source = () => [];
const files: Source = () => [FILES];

/**
 * The one choice of the workspaces for suggestions, as the command makes it: a given one is the only
 * one, and else the arguments select it. `elsewhere` says whether the value can name
 * another one. A configuration that cannot be read may have any project, so the command stays there.
 */
function chooseWorkspaces(
  io: Io,
  given: string,
  command: Command | undefined,
  typed: readonly string[],
  elsewhere: boolean,
): Workspaces {
  if (io.rootGiven === true || command === undefined) {
    return { others: [], root: given };
  }
  const found = workspaceFor(io.env, currentWorkspace(io, undefined), command, typed);
  const root = found.outside === undefined ? found.root : null;
  const real = root === null ? null : (realpathIfExists(root) ?? root);
  if (real !== null && isUnreadable(real)) {
    return { others: [], root };
  }
  // Outside a workspace, an ID can be of any.
  const search = elsewhere || (root === null && /^(?:message|question)$/u.test(ruleOf(command)));
  return { others: search ? workspaceRoots().filter((other) => other !== real) : [], root };
}

/** The layouts at `roots`, without those that cannot be read. */
const readable = (roots: readonly string[]): Layout[] =>
  roots.flatMap((root) => {
    try {
      return [loadLayout(root)];
    } catch {
      return [];
    }
  });

function layouts({ workspaces }: Lookup): Layout[] {
  const { others, root } = workspaces();
  return readable([...(root === null ? [] : [root]), ...others]);
}

const projectIds: Source = (lookup) =>
  layouts(lookup).flatMap(({ config }) => Object.keys(config.projects));
const addresses: Source = (lookup) =>
  layouts(lookup).flatMap(({ config }) => [
    ...new Set([...Object.keys(config.projects), ...roleAddresses(config)]),
  ]);
const roles: Source = (lookup) => addresses(lookup).filter((address) => address.includes("/"));

/** What `read` finds in the store of a workspace. It waits for no command that writes there. */
function stored(layout: Layout, read: (store: Store) => readonly string[]): readonly string[] {
  const store = Store.readLayout(layout, { lockTimeoutSeconds: 0 });
  try {
    return store === null ? [] : read(store);
  } finally {
    store?.close();
  }
}

/** What `read` finds in the stores of the workspaces, without those that cannot be read. */
const storedIds = (lookup: Lookup, read: (store: Store) => readonly string[]): readonly string[] =>
  layouts(lookup).flatMap((layout) => {
    try {
      return stored(layout, read);
    } catch {
      return [];
    }
  });

/** Whether a value takes the item `id` of `project`, whose work file has `fields`. */
type Accepts = (project: Project, id: string, fields: FrontMatter["fields"]) => boolean;

const statusOf = ({ status }: FrontMatter["fields"]) =>
  typeof status === "string" ? status : null;
const open: Accepts = (_project, _id, fields) => isOpen(statusOf(fields));

/** The IDs of the items of `project` that `accepts` takes; none when it cannot be read. */
function itemIds(git: GitRunner, project: Project, accepts: Accepts): string[] {
  if (project.checkout === null) {
    return [];
  }
  try {
    return [...itemWorkFiles(git, project).files]
      .filter(([id, { branch, main, text }]) => {
        if (!WORK_ID.test(id)) {
          return false;
        }
        try {
          const file = parseWorkFile(project, id, text, branch, main !== undefined);
          return accepts(project, id, { ...file.fields, status: file.status ?? "" });
        } catch {
          // The commands refuse an item whose work file is not valid.
          return false;
        }
      })
      .map(([id]) => id);
  } catch {
    return [];
  }
}

/** The items of the project `id` of a workspace, without a look at its other projects. */
function itemsOfProject(io: Io, layout: Layout, id: string, accepts: Accepts): string[] {
  const { config } = layout;
  const entry = Object.hasOwn(config.projects, id) ? config.projects[id] : undefined;
  const git = localGit(io.env);
  return entry === undefined
    ? []
    : listProjects(git, { ...layout, config: { ...config, projects: { [id]: entry } } }).flatMap(
        (project) => itemIds(git, project, accepts),
      );
}

const qualified = (project: string) => (id: string) => `${project}:${id}`;

/**
 * The items that `acceptsIn` takes in a workspace: the ID alone in the project of the working directory,
 * and PROJECT:ID in the others of the workspace. Another workspace gives `PROJECT:`, and its items once
 * the word names the project.
 */
const itemsWhere =
  (acceptsIn: (layout: Layout) => Accepts): Source =>
  (lookup) => {
    const { io, word, workspaces } = lookup;
    if (word.includes(":")) {
      const named = word.split(":")[0]!;
      const layout = layouts(lookup).find(({ config }) => Object.hasOwn(config.projects, named));
      return layout === undefined
        ? []
        : itemsOfProject(io, layout, named, acceptsIn(layout)).map(qualified(named));
    }
    const { others, root } = workspaces();
    const [layout] = readable(root === null ? [] : [root]);
    const git = localGit(io.env);
    const projects = layout === undefined ? [] : listProjects(git, layout);
    const accepts = layout === undefined ? open : acceptsIn(layout);
    const own =
      projectAt(git, projects, io.cwd) ?? (projects.length === 1 ? projects[0] : undefined);
    return [
      ...projects.flatMap((project) => {
        const ids = itemIds(git, project, accepts);
        return project === own ? ids : ids.map(qualified(project.id));
      }),
      ...readable(others).flatMap(({ config }) =>
        Object.keys(config.projects).map((id) => `${id}:`),
      ),
    ];
  };

const workItems = itemsWhere(() => open);

/**
 * The items that `work close` takes: the open ones, and those whose work file is closed while their
 * store record is not. A closed file without a record, or with a store that cannot be read, is left out.
 */
const closableItems = itemsWhere((layout) => {
  let unclosed: ReadonlySet<string> = new Set();
  try {
    unclosed = new Set(
      stored(layout, (store) =>
        [...readWorkRecords(store)]
          .filter(([, { finishedAt }]) => finishedAt === null)
          .map(([key]) => key),
      ),
    );
  } catch {
    // The open items need no store.
  }
  return (project, id, fields) =>
    open(project, id, fields) ||
    (isClosed(statusOf(fields)) && unclosed.has(`${project.id}\n${id}`));
});

/** The open items that `session start ADDRESS --work` accepts: those of the one role of ADDRESS. */
const roleItems: Source = ({ io, typed: [address], word, workspaces }) => {
  if (address === undefined) {
    return [];
  }
  const { root } = workspaces();
  if (root === null) {
    return [];
  }
  const layout = loadLayout(root);
  const { project } = parseAddress(address);
  const owner = resolveRecipient(layout.config.projects, address);
  const ids = itemsOfProject(
    io,
    layout,
    project,
    (at, id, fields) => open(at, id, fields) && workOwner(at, fields) === owner,
  );
  return word.includes(":") ? ids.map(qualified(project)) : ids;
};

const pendingQuestions: Source = (lookup) =>
  storedIds(lookup, (store) => listQuestions(store, { states: ["pending"] }).map(({ id }) => id));

/** A link to a work item or a question. Other kinds are free text. */
const links: Source = (lookup) => {
  const [, kind, word = ""] = /^(work|question):(.*)$/su.exec(lookup.word) ?? [];
  return kind === undefined
    ? ["work:", "question:"]
    : (kind === "work" ? workItems : pendingQuestions)({ ...lookup, word }).map(qualified(kind));
};

/**
 * What each placeholder of SPECS takes. A key with a topic or a command is for that one only, and one in
 * brackets for an optional argument only. A placeholder such as `open|closed` lists its own values.
 */
const SOURCES: Readonly<Record<string, Source>> = {
  "%ID": nothing,
  ADDRESS: addresses,
  // The items follow once a project is typed, so that they do not hide the addresses. An item of
  // another workspace is refused.
  "ADDRESS|PROJECT:WORK_ID": (lookup) =>
    lookup.word.includes(":")
      ? workItems({ ...lookup, workspaces: () => ({ ...lookup.workspaces(), others: [] }) })
      : addresses(lookup),
  DATE: nothing,
  DIR: files,
  DURATION: nothing,
  FILE: files,
  HARNESS: () => HARNESSES,
  ID: nothing,
  "ID=local|published": (lookup) =>
    workItems(lookup).flatMap((id) => [`${id}=local`, `${id}=published`]),
  IDS: nothing,
  KEY: nothing,
  "KIND:ID": links,
  LABEL: nothing,
  MODEL: nothing,
  N: nothing,
  NAME: nothing,
  NEW: nothing,
  PATH: files,
  PID: nothing,
  PROJECT: projectIds,
  "PROJECT/NEW": (lookup) => projectIds(lookup).map((id) => `${id}/`),
  "PROJECT/OLD": roles,
  "PROJECT/ROLE": roles,
  REASON: nothing,
  ROLE: nothing,
  SHORT: nothing,
  TEXT: nothing,
  WORD: nothing,
  WORK: workItems,
  // The ID of a new item, which only its project is known of.
  "[WORK]": (lookup) => projectIds(lookup).map((id) => `${id}:`),
  "harness HARNESS": () => RELAY_HARNESSES,
  "instructions NAME": () => NAMES,
  "msg ID": (lookup) =>
    storedIds(lookup, (store) =>
      messageRows(store, null, OPEN_MESSAGE_STATES).map(({ id }) => id as string),
    ),
  "question ID": pendingQuestions,
  // The ID of a new question.
  "question [ID]": nothing,
  "session WORK": roleItems,
  "work close WORK": closableItems,
};

/** The values that `placeholder` takes in `command`, or undefined when nothing decides them. */
export function sourceOf(command: Command | null, placeholder: string): Source | undefined {
  if (/^[a-z][a-z-]*(?:\|[a-z][a-z-]*)+$/u.test(placeholder)) {
    return () => placeholder.split("|");
  }
  const one = placeholder.replace("...", "");
  const topic = command?.split(" ")[0];
  return [one, one.replace(/^\[([^\]]*)\]$/u, "$1")]
    .flatMap((name) => [SOURCES[`${command} ${name}`], SOURCES[`${topic} ${name}`], SOURCES[name]])
    .find((source) => source !== undefined);
}

/** The positional arguments of a form, as its help shows them. */
export function positionalsOf(form: readonly string[]): string[] {
  return form.flatMap((token) =>
    token === "id" ? ["ID"] : token === "id?" ? ["[ID]"] : /^\[?[A-Z]/u.test(token) ? [token] : [],
  );
}

/** The positional argument of a form at `index`: only a last one with `...` repeats. */
function positionalAt(form: readonly string[], index: number): string | undefined {
  const positionals = positionalsOf(form);
  const last = positionals.at(-1);
  return positionals[index] ?? (last?.includes("...") === true ? last : undefined);
}

/** The options of a form, with those that exclude each other in one group. */
function optionsOf(form: readonly string[]): string[][] {
  return form
    .filter((token) => /^[a-z]/u.test(token) && !/^id\??$/u.test(token))
    .map((token) =>
      token
        .replace("?", "")
        .split("|")
        .map((name) => name.split("=")[0]!),
    );
}

interface Arguments {
  /** The values of each option given, by name. */
  readonly given: ReadonlyMap<string, readonly string[]>;
  /** The option whose value the next word is. */
  readonly pending: string | undefined;
  /** Whether `--` ended the options. */
  readonly ended: boolean;
  readonly rest: readonly string[];
}

/**
 * Take the options of `args` for which `takesValue` answers, true for one with a value; the others
 * stay in `rest`, as does `--`.
 */
function takeOptions(
  args: readonly string[],
  takesValue: (name: string) => boolean | undefined,
): Arguments {
  const given = new Map<string, string[]>();
  const rest: string[] = [];
  let pending: string | undefined;
  let ended = false;
  for (const arg of args) {
    const [, name = "", value] = /^--([a-z-]+)(?:=(.*))?$/su.exec(arg) ?? [];
    const takes = ended ? undefined : takesValue(name);
    if (pending !== undefined) {
      given.get(pending)!.push(arg);
      pending = undefined;
    } else if (takes === undefined) {
      ended ||= arg === "--";
      rest.push(arg);
    } else {
      given.set(name, [...(given.get(name) ?? []), ...(value === undefined ? [] : [value])]);
      pending = takes && value === undefined ? name : undefined;
    }
  }
  return { ended, given, pending, rest };
}

const takeGlobals = (words: readonly string[]): Arguments =>
  takeOptions(words, (name) =>
    Object.hasOwn(GLOBAL_OPTIONS, name) ? GLOBAL_OPTIONS[name] !== null : undefined,
  );

/** What bash makes of a finished word, without expanding anything in it. */
const unquoted = (word: string): string =>
  word.replace(
    /'([^']*)'|"((?:[^"\\]|\\.)*)"|\\(.)/gsu,
    (_, single?: string, double?: string, escaped?: string) =>
      single ?? double?.replace(/\\(["$\\`])/gu, "$1") ?? escaped!,
  );

/** WORDS as typed, as bash reads them; the last, which is to complete, only loses its opening quote. */
const asRead = (words: readonly string[]): string[] =>
  words.map((word, index) =>
    index < words.length - 1 ? unquoted(word) : word.replace(/["']/u, ""),
  );

/** The words after `completion suggest --`, or undefined for other arguments. */
function wordsOf(args: readonly string[]): readonly string[] | undefined {
  return args[0] === "completion" && args[1] === "suggest" && args[2] === "--"
    ? asRead(args.slice(3))
    : undefined;
}

/** The `--workspace` among the words that the arguments of `completion suggest` complete. */
export function typedRoot(args: readonly string[]): string | undefined {
  return takeGlobals(wordsOf(args)?.slice(0, -1) ?? [])
    .given.get(WORKSPACE_OPTION)
    ?.at(-1)
    ?.replace(/^~(?=\/|$)/u, homedir);
}

/** The command words that can follow `words`. */
function nextWords(words: readonly string[]): string[] {
  const next = COMMANDS.filter((command) => !NOT_BY_HAND.includes(command))
    .map((command) => command.split(" "))
    .filter((path) => words.every((word, index) => word === path[index]))
    .flatMap((path) => path[words.length] ?? []);
  return [...new Set(next)];
}

/** What can follow `words`, of which the last is the word to complete. */
export function suggestions(io: Io, root: string, words: readonly string[]): string[] {
  const word = words.at(-1) ?? "";
  const globals = takeGlobals(words.slice(0, -1));
  const found = commandOf(globals.rest);
  const spec: CommandSpec =
    found === undefined ? { forms: [], options: {}, summary: "" } : SPECS[found.command];
  const { ended, given, pending, rest } = takeOptions(found?.rest ?? globals.rest, (name) =>
    name !== "id" && Object.hasOwn(spec.options, name)
      ? spec.options[name]!.type === "string"
      : undefined,
  );
  const typed = rest.filter((arg) => arg !== "--");

  const matching = (values: readonly string[], prefix = ""): string[] =>
    values
      .map((value) => (value === FILES ? value : `${prefix}${value}`))
      .filter((value) => value === FILES || value.startsWith(word));
  const values = (placeholder: string, elsewhere: boolean, prefix = ""): string[] =>
    matching(
      sourceOf(
        found?.command ?? null,
        placeholder,
      )?.({
        io,
        typed,
        word: word.slice(prefix.length),
        workspaces: () => chooseWorkspaces(io, root, found?.command, typed, elsewhere),
      }) ?? [],
      prefix,
    );
  // `msg send` stays in its workspace with a declared sender or a linked item.
  const sends =
    found?.command === "msg send" &&
    !given.has("from") &&
    given.get("link")?.some((link) => link.startsWith("work:")) !== true;
  /** The values of an option, or nothing for one that takes none. */
  const optionValues = (name: string, prefix?: string): string[] => {
    const placeholder = Object.hasOwn(GLOBAL_OPTIONS, name)
      ? GLOBAL_OPTIONS[name]
      : spec.options[name]?.type === "string"
        ? valueOf(spec, name)
        : null;
    return placeholder == null ? [] : values(placeholder, sends && name === "to", prefix);
  };

  // The forms that take what is typed so far.
  const forms = spec.forms.filter((form) => {
    const options = optionsOf(form).flat();
    return (
      [...given.keys()].every((option) => options.includes(option)) &&
      (typed.length === 0 || positionalAt(form, typed.length - 1) !== undefined)
    );
  });
  /** Whether the option `name` can take a value here: its form fits, and nothing on the line excludes it. */
  const fits = (name: string): boolean =>
    Object.hasOwn(GLOBAL_OPTIONS, name)
      ? !globals.given.get(name)?.length
      : forms
          .flatMap(optionsOf)
          .some(
            (group) =>
              group.includes(name) &&
              group.every(
                (option) =>
                  spec.options[option]!.multiple === true ||
                  (option === name ? !given.get(option)?.length : !given.has(option)),
              ),
          );
  const awaited = globals.pending ?? pending;
  if (awaited !== undefined) {
    return fits(awaited) ? optionValues(awaited) : [];
  }
  const [prefix, name] = /^--([a-z-]+)=/u.exec(word) ?? [];
  if (!ended && name !== undefined) {
    return fits(name) ? optionValues(name, prefix) : [];
  }

  const options = new Set(
    forms
      .flatMap(optionsOf)
      .filter((group) =>
        group.every((option) => !given.has(option) || spec.options[option]!.multiple === true),
      )
      .flat()
      .map((option) => `--${option}`),
  );
  if (!ended && word.startsWith("-")) {
    const unused = Object.keys(GLOBAL_OPTIONS).filter((option) => !globals.given.has(option));
    return matching([...options, ...unused.map((option) => `--${option}`), "-h"]);
  }
  if (found === undefined) {
    const [first] = globals.rest;
    return matching(
      first === "help"
        ? nextWords(globals.rest.slice(1))
        : [...nextWords(globals.rest), ...(first === undefined ? ["help"] : [])],
    );
  }
  const placeholders = new Set(forms.flatMap((form) => positionalAt(form, typed.length) ?? []));
  const names = [...placeholders]
    .flatMap((placeholder) =>
      values(placeholder, typed.length === 0 && NAMES_PROJECT.test(placeholder)),
    )
    .filter((value) => !typed.includes(value));
  return names.length === 0 && word === "" && !ended ? [...options] : [...new Set(names)];
}

export const completionBash: Handler = (io, _root, args) => {
  try {
    parseOptions(SPECS["completion bash"].options, args);
    io.out(BASH_SCRIPT);
    return EXIT_OK;
  } catch (error) {
    return fail(io, error, "completion bash");
  }
};

/** `completion suggest -- WORD...`. A failed lookup gives no suggestions and no message. */
export const completionSuggest: Handler = (io, root, args) => {
  let words;
  try {
    // The words can be blank, which `parseOptions` refuses.
    const end = args.indexOf("--");
    const { positionals } = parseOptions(
      SPECS["completion suggest"].options,
      end < 0 ? args : args.slice(0, end),
      ["[WORD...]"],
    );
    words = asRead([...positionals, ...(end < 0 ? [] : args.slice(end + 1))]);
  } catch (error) {
    return fail(io, error, "completion suggest");
  }
  try {
    io.out(
      suggestions(io, root, words)
        .map((line) => `${line}\n`)
        .join(""),
    );
  } catch {
    // Nothing prints at the prompt.
  }
  return EXIT_OK;
};
