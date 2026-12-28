// The `msg` verbs. Identity comes from the calling session: `msg list` needs one, and a plain
// shell writes as the operator. `msg send` alone names its sender explicitly with `--from`; a
// duplicate send exits 0 like a stored one. A send to a project of another workspace on this machine
// writes into that root's store and attempts the wake there, under its registry and pause.
import { isUtf8 } from "node:buffer";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { parseAddress } from "../../core/address.ts";
import { EXIT_OK, type Handler, print } from "../../core/cli/io.ts";
import { commandRoot, rootAt } from "../../core/cli/root.ts";
import { hasProject, isRecorded, workspaceRoots } from "../../core/configuration/findWorkspace.ts";
import {
  CONFIG_FILE_NAME,
  ConfigInvalid,
  ConfigMissing,
  type Layout,
  loadLayout,
  STATE_DIR_NAME,
} from "../../core/configuration/layout.ts";
import { linkedWorkspace } from "../../core/configuration/workspaceLink.ts";
import { systemGit } from "../../core/git.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import { RegistryInvalid, RegistryRoleUnconfigured } from "../../registry/store.ts";
import { historyAddresses } from "../../store/addresses.ts";
import { registry, type StoreServiceContext } from "../../store/context.ts";
import { RECORD_ID } from "../../store/decisions/questions.ts";
import type { Origin } from "../../store/messages/messages.ts";
import {
  type Addressee,
  MESSAGE_KEY,
  storeClose,
  storeHistory,
  storeMessageList,
  storePeekMessage,
  storeSend,
} from "../../store/messages/service.ts";
import {
  identifyCaller,
  type SessionActor,
  sessionOf,
  withoutSession,
} from "../../store/sessions/identity.ts";
import { type MessageLink, ReasonedStoreError, reasonLine, StoreError } from "../../store/types.ts";
import { openWorkTarget } from "../../work/live.ts";
import {
  fail,
  harnessName,
  isoInstant,
  parseOptions,
  refuseBlankValues,
  systemClock,
  text,
  Usage,
  usage,
  type Values,
  wellFormed,
} from "../args.ts";
import { exists } from "../configEdit.ts";
import { projectNowhere, unreadableNote, workspaceNamed } from "../namedWorkspace.ts";
import { sessionLookup } from "../sessionLookup.ts";
import { storeContext, storeVerb, workReference } from "./context.ts";
import { closeText, historyText, messageListText, sendText, showText } from "./messageText.ts";

export const MSG_SEND_OPTIONS = {
  body: { type: "string" },
  "body-file": { type: "string" },
  from: { type: "string" },
  fyi: { type: "boolean" },
  harness: { type: "string" },
  key: { type: "string" },
  link: { multiple: true, type: "string" },
  to: { type: "string" },
} as const;

export const MSG_HISTORY_OPTIONS = {
  limit: { type: "string" },
  since: { type: "string" },
} as const;

export const MSG_LIST_OPTIONS = { peek: { type: "boolean" } } as const;

/** `value` when it is a well-formed address; a malformed one is a usage error. */
export function wellFormedAddress(value: string): string {
  parseAddress(value);
  return value;
}

/** A message ID given as `what`: a lowercase UUID. */
function messageId(what: string, value: string): string {
  return wellFormed(what, value, isCanonicalUuid, "a message ID, a lowercase UUID");
}

/** A question ID given as `what`. */
export function questionId(what: string, value: string): string {
  return wellFormed(
    what,
    value,
    RECORD_ID,
    "a question ID of lowercase letters, digits and '-', at most 128 characters",
  );
}

function links(values: Values): MessageLink[] {
  return ((values.link as string[] | undefined) ?? []).map((value) => {
    const at = value.indexOf(":");
    if (at <= 0 || at === value.length - 1) {
      throw new Usage("--link needs KIND:ID");
    }
    return { kind: value.slice(0, at), ref: value.slice(at + 1) };
  });
}

function sendRequest(args: readonly string[]) {
  const { values } = parseOptions(MSG_SEND_OPTIONS, args);
  refuseBlankValues(values as Values);
  const file = text(values, "body-file");
  const body = text(values, "body");
  if ((file === undefined) === (body === undefined)) {
    throw new Usage("give exactly one of --body or --body-file");
  }
  const key = text(values, "key");
  if (key !== undefined && !MESSAGE_KEY.test(key)) {
    throw new Usage("--key takes 1 to 256 letters, digits, '.', '_', ':' or '-'");
  }
  const from = text(values, "from");
  const to = text(values, "to");
  if (to === undefined) {
    throw new Usage("--to is required");
  }
  const harness = text(values, "harness");
  if (harness !== undefined && to.includes(":")) {
    throw new Usage("--harness needs --to with a project or role");
  }
  const linked = links(values);
  const target = {
    to: to.includes(":") ? to : wellFormedAddress(to),
    ...(harness === undefined ? {} : { harness: harnessName(harness) }),
  };
  return {
    body,
    file,
    // An item and a declared sender are of the root, which the commands of another do not read.
    own: from !== undefined || to.includes(":") || linked.some(isWork),
    send: {
      fyi: values.fyi === true,
      links: linked,
      ...(from === undefined ? {} : { from: wellFormedAddress(from) }),
      ...(key === undefined ? {} : { key }),
    },
    target,
  };
}

const isWork = ({ kind }: MessageLink) => kind === "work";

/** Errors of a root this version cannot read: its configuration, registry or journal. */
const UNREADABLE_CODES = new Set(["chain-broken", "journal-chain-broken", "journal-corrupt"]);

/** `error` from the root at `path`, as `workspace-unreadable` when this version cannot read it. */
function fromWorkspace(path: string, error: unknown): unknown {
  const named = (cause: string) =>
    new ReasonedStoreError("workspace-unreadable", reasonLine(`${path}: ${cause}`));
  if (error instanceof ConfigInvalid) {
    return new ReasonedStoreError(
      "workspace-unreadable",
      reasonLine(
        `the workspace configuration is invalid (${error.issues.join("; ")}); restore ${CONFIG_FILE_NAME}`,
      ),
    );
  }
  if (error instanceof RegistryInvalid) {
    return named(error.issues.join("; "));
  }
  if (error instanceof RegistryRoleUnconfigured) {
    return named(`a session of the unconfigured role ${error.key}`);
  }
  if (error instanceof StoreError && UNREADABLE_CODES.has(error.code)) {
    return named(error.code);
  }
  return error;
}

const isFolder = (path: string) =>
  statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/** The layout of the root at `path`: `workspace-missing` without one there. */
export function workspaceLayout(env: NodeJS.ProcessEnv, path: string): Layout {
  const missing = () =>
    new ReasonedStoreError(
      "workspace-missing",
      reasonLine(
        `the workspace folder is missing or has no ${CONFIG_FILE_NAME}: give the folder that holds it`,
      ),
    );
  if (!isFolder(path)) {
    throw missing();
  }
  try {
    return loadLayout(rootAt(env, realpathSync(path)));
  } catch (error) {
    throw error instanceof ConfigMissing ? missing() : fromWorkspace(path, error);
  }
}

/**
 * The workspace that `folder`, a real path without a configuration of its own, is or was in, or
 * null: the nearest one at or above it, or the one that the link of a checkout there names.
 */
function enclosingWorkspace(folder: string): string | null {
  for (let at = folder; ; at = dirname(at)) {
    if (exists(join(at, CONFIG_FILE_NAME))) {
      return at;
    }
    const linked = linkedWorkspace(at);
    if (linked !== null) {
      return linked;
    }
    // A move that took every project away leaves its state, and no workspace, behind.
    const state = join(at, STATE_DIR_NAME);
    if (exists(state) && isRecorded(at) && !exists(join(state, "moved", CONFIG_FILE_NAME))) {
      return at;
    }
    if (at === dirname(at)) {
      return null;
    }
  }
}

/**
 * The caller's own workspace, or null outside one. A root that was given, or that the working
 * directory lies in, and that cannot be read is an error: its projects are unknown, so an address
 * could find the project of another workspace instead.
 */
function ownLayout(io: Parameters<Handler>[0], root: string): Layout | null {
  try {
    return workspaceLayout(io.env, root);
  } catch (error) {
    const missing = error instanceof StoreError && error.code === "workspace-missing";
    if (io.rootGiven === true || !missing) {
      throw error;
    }
  }
  const around = enclosingWorkspace(realpathSync(root));
  if (around !== null) {
    workspaceLayout(io.env, around);
  }
  return null;
}

/** The layout of each root that can know the caller: its own, the working directory's, any other. */
function* callerLayouts(io: Parameters<Handler>[0], own: Layout | null): Generator<Layout> {
  if (own !== null) {
    yield own;
  }
  for (const root of [() => [commandRoot({ cwd: io.cwd, env: {} }, undefined)], workspaceRoots]) {
    let paths: string[] = [];
    try {
      paths = root();
    } catch {
      // A folder or a user configuration that cannot be read names no root.
    }
    for (const path of paths) {
      try {
        yield loadLayout(path);
      } catch {
        // A root that cannot be read does not know the caller.
      }
    }
  }
}

/**
 * The sender of a message, never refused: the operator without a session variable, else the
 * session's role in the root that has it, or a session without a known role when none does, so that
 * the message never reads as the user's.
 */
function origin(io: Parameters<Handler>[0], own: Layout | null): Origin | "operator" {
  try {
    if (sessionOf(io.env, own ?? undefined) === null) {
      return "operator";
    }
  } catch {
    // Two session variables, or a Vibe session that this root does not have.
  }
  for (const layout of callerLayouts(io, own)) {
    try {
      const actor = identifyCaller(
        registry({ clock: systemClock, env: io.env, layout }),
        io.env,
        layout,
      );
      return {
        address: actor.address!,
        root: layout.root,
        session: (actor as SessionActor).session,
      };
    } catch {
      // The next root may have it.
    }
  }
  return { address: null, root: own?.root ?? null, session: null };
}

/**
 * The context of the workspace at `path` for a send from elsewhere. Its wakes name that root's own
 * installed Coordination Kit, else the running one; the caller's session variables are left out,
 * since that root does not have the session.
 */
function workspaceContext(io: Parameters<Handler>[0], layout: Layout): StoreServiceContext {
  const entry = join(
    layout.root,
    "node_modules",
    "@andornaut",
    "coordination-kit",
    "dist",
    "cli.js",
  );
  return {
    clock: systemClock,
    env: withoutSession(io.env),
    layout,
    ...(existsSync(entry) ? { entry } : io.entry === undefined ? {} : { entry: io.entry }),
  };
}

/** `--to PROJECT:WORK_ID` addresses the open item's role. */
function addressee(context: ReturnType<typeof storeContext>, send: Addressee): Addressee {
  if (!("to" in send) || !send.to.includes(":")) {
    return send;
  }
  const item = workReference(context, "--to", send.to);
  const [repository, id] = item.split(":") as [string, string];
  const { owner } = openWorkTarget(systemGit(context.env), context.layout, { id, repository });
  return { address: owner, item };
}

/**
 * The root of `project` when it is not the own one; null for the own one, or when no workspace has
 * the project, which the own root then reports.
 */
function otherRoot(own: Layout | null, project: string): string | null {
  const found = workspaceNamed(project, own?.root);
  if (found === null && (own === null || unreadableNote() !== null)) {
    throw projectNowhere("recipient-unknown", project);
  }
  return found === own?.root ? null : found;
}

/** Why the root does not know the caller. */
const WITHOUT_ROLE: ReadonlySet<string> = new Set(["caller-ambiguous", "caller-unbound"]);

/** The descriptor that `--body-file -` reads. */
const STDIN = 0;

export const msgSend: Handler = async (io, root, args) => {
  let request;
  let bytes: Buffer | undefined;
  try {
    request = sendRequest(args);
    if (request.file !== undefined) {
      // A body file that cannot be read is a usage error, like any other bad argument.
      try {
        bytes = readFileSync(request.file === "-" ? STDIN : resolve(io.cwd, request.file));
      } catch (error) {
        // The system's message names the path, which a usage error never repeats.
        const code = error instanceof Error && "code" in error ? ` (${String(error.code)})` : "";
        throw new Usage(`--body-file cannot be read${code}`);
      }
    }
  } catch (error) {
    return usage(io, "msg send", error);
  }
  try {
    let text = request.body;
    if (bytes !== undefined) {
      if (!isUtf8(bytes)) {
        throw new StoreError("body-encoding-invalid");
      }
      text = bytes.toString("utf8");
    }
    const body = text!;
    const own = ownLayout(io, root);
    const { to } = request.target;
    const project = to.includes(":") ? to.slice(0, to.indexOf(":")) : parseAddress(to).project;
    let there: string | null = null;
    if (!request.own) {
      there = otherRoot(own, project);
    } else if (own !== null && hasProject(own.root, project)) {
      workspaceNamed(project, own.root);
    }
    if (there !== null) {
      const layout = workspaceLayout(io.env, there);
      const from = origin(io, own);
      try {
        // A session of the other workspace sends there as in its own.
        const local = from !== "operator" && from.address !== null && from.root === layout.root;
        const result = await storeSend(
          local ? storeContext(io, there) : workspaceContext(io, layout),
          {
            ...request.send,
            ...request.target,
            body,
            ...(local ? {} : { elsewhere: from }),
          },
        );
        print(io, result, (sent) => sendText(sent, sessionLookup(there)));
        const note = unreadableNote();
        if (note !== null) {
          io.err(`coordination-kit: warning: ${note}\n`);
        }
        return EXIT_OK;
      } catch (error) {
        throw fromWorkspace(there, error);
      }
    }
    const context = storeContext(io, root);
    const send = { ...request.send, ...addressee(context, request.target), body };
    let result;
    try {
      result = await storeSend(context, send);
    } catch (error) {
      if (!(error instanceof StoreError) || !WITHOUT_ROLE.has(error.code)) {
        throw error;
      }
      // The refusal came before anything was stored.
      result = await storeSend(
        { ...context, env: withoutSession(io.env) },
        { ...send, elsewhere: origin(io, own) },
      );
    }
    print(io, result, (sent) => sendText(sent, sessionLookup(root)));
    return EXIT_OK;
  } catch (error) {
    return fail(io, error, "msg send");
  }
};

export const msgClose: Handler = storeVerb(
  "msg close",
  {},
  (context, _values, ids) =>
    storeClose(
      context,
      ids.map((id) => messageId("ID", id)),
    ),
  closeText,
  ["ID..."],
);

export const msgHistory: Handler = storeVerb(
  "msg history",
  MSG_HISTORY_OPTIONS,
  (context, values, addresses) => {
    const since = text(values, "since");
    const limit = text(values, "limit");
    if (limit !== undefined && !/^[1-9][0-9]{0,5}$/.test(limit)) {
      throw new Usage("--limit takes 1 to 999999");
    }
    return storeHistory(context, {
      ...(limit === undefined ? {} : { limit: Number(limit) }),
      ...(addresses.length === 0
        ? {}
        : {
            roles: [
              ...new Set(
                addresses.flatMap((address) =>
                  historyAddresses(context.layout, wellFormedAddress(address), "address-unknown"),
                ),
              ),
            ],
          }),
      ...(since === undefined ? {} : { since: isoInstant(since) }),
    });
  },
  historyText,
  ["[ADDRESS...]"],
);

/** `msg list [--peek]`: `--peek` lists the same messages and records nothing. */
export const msgList: Handler = storeVerb(
  "msg list",
  MSG_LIST_OPTIONS,
  (context, values) => storeMessageList(context, { peek: values.peek === true }),
  messageListText,
);

/** `msg show ID`: one message with its body and wake diagnostics, recording nothing. */
export const msgShow: Handler = storeVerb(
  "msg show",
  {},
  (context, _values, [id]) => storePeekMessage(context, messageId("ID", id!)),
  showText,
  ["ID"],
);
