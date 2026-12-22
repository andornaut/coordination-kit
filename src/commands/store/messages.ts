// The `msg` verbs. Identity comes from the calling session: `msg inbox` needs one, and a plain
// shell writes as the operator. `msg send` alone names its sender explicitly with `--from`; a
// duplicate send exits 0 like a stored one. `msg send --workspace PATH` writes into the store of
// another root on this machine and attempts the wake there, under that root's registry and pause.
import { isUtf8 } from "node:buffer";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import { AddressError, parseAddress } from "../../core/address.ts";
import { EXIT_OK, type Handler, jsonLine } from "../../core/cli/io.ts";
import { CONFIG_FILE_NAME } from "../../core/configuration/config.ts";
import {
  ConfigInvalid,
  ConfigMissing,
  type Layout,
  loadLayout,
} from "../../core/configuration/layout.ts";
import { repositoryRoot, systemGit } from "../../core/git.ts";
import { RegistryCrewUnconfigured, RegistryInvalid } from "../../registry/store.ts";
import { historyCrews, rootRecipient } from "../../store/addresses.ts";
import { registry, type StoreServiceContext } from "../../store/context.ts";
import type { Origin } from "../../store/messages/messages.ts";
import {
  type Addressee,
  MESSAGE_KEY,
  storeClose,
  storeHistory,
  storeInbox,
  storePeekMessage,
  storeSend,
} from "../../store/messages/service.ts";
import { identifyCaller, sessionOf, withoutSession } from "../../store/sessions/identity.ts";
import { type MessageLink, ReasonedStoreError, reasonLine, StoreError } from "../../store/types.ts";
import { openWorkTarget } from "../../work/live.ts";
import {
  errorMessage,
  fail,
  isoInstant,
  parseOptions,
  refuseBlankValues,
  systemClock,
  text,
  Usage,
  usage,
  type Values,
} from "../args.ts";
import { storeContext, storeVerb, workReference } from "./context.ts";
import { closeText, inboxText, showText } from "./messageText.ts";

export const MSG_SEND_OPTIONS = {
  body: { type: "string" },
  "body-file": { type: "string" },
  "default-crew": { type: "boolean" },
  from: { type: "string" },
  fyi: { type: "boolean" },
  key: { type: "string" },
  link: { multiple: true, type: "string" },
  session: { type: "string" },
  to: { type: "string" },
  workspace: { type: "string" },
} as const;

export const MSG_CLOSE_OPTIONS = {
  evidence: { multiple: true, type: "string" },
  question: { type: "string" },
  "superseded-by": { type: "string" },
  work: { type: "string" },
} as const;

/** `id` is the optional ADDRESS positional. */
export const MSG_HISTORY_OPTIONS = {
  id: { type: "string" },
  limit: { type: "string" },
  since: { type: "string" },
} as const;

export const INBOX_OPTIONS = { peek: { type: "boolean" } } as const;

export const MSG_SHOW_OPTIONS = {} as const;

/** A well-formed address, or a usage error. */
export function wellFormedAddress(value: string): string {
  try {
    parseAddress(value);
  } catch (error) {
    if (error instanceof AddressError) {
      throw new Usage(error.message, "option-value");
    }
    throw error;
  }
  return value;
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
    throw new Usage("give exactly one of --body or --body-file", { kind: "missing", name: "body" });
  }
  const key = text(values, "key");
  if (key !== undefined && !MESSAGE_KEY.test(key)) {
    throw new Usage("--key takes 1 to 256 letters, digits, '.', '_', ':' or '-'");
  }
  const from = text(values, "from");
  const workspace = text(values, "workspace");
  const to = text(values, "to");
  const session = text(values, "session");
  if (to !== undefined && session !== undefined) {
    throw new Usage("give only one of --to or --session");
  }
  if (to === undefined && session === undefined && workspace === undefined) {
    throw new Usage("give exactly one of --to or --session", {
      kind: "missing",
      name: "to",
    });
  }
  const defaultCrew = values["default-crew"] === true;
  if (defaultCrew && (to === undefined || to.includes(":") || parseAddress(to).crew !== null)) {
    throw new Usage("--default-crew needs --to APP", "option-value");
  }
  const linked = links(values);
  // A work item lives in the sender's root, which the other workspace's commands do not read.
  if (
    workspace !== undefined &&
    (from !== undefined ||
      session !== undefined ||
      to?.includes(":") === true ||
      linked.some(isWork))
  ) {
    throw new Usage(
      "--workspace takes an optional --to ADDRESS and --default-crew, and no --from, --session, " +
        "APP:WORK_ID or work link",
      "option-value",
    );
  }
  const target: Addressee | undefined =
    session !== undefined
      ? { session }
      : to === undefined
        ? undefined
        : {
            to: to.includes(":") ? to : wellFormedAddress(to),
            ...(defaultCrew ? { defaultCrew } : {}),
          };
  return {
    body,
    file,
    send: {
      fyi: values.fyi === true,
      links: linked,
      ...(from === undefined ? {} : { from: wellFormedAddress(from) }),
      ...(key === undefined ? {} : { key }),
    },
    target,
    workspace,
  };
}

const isWork = ({ kind }: MessageLink) => kind === "work";

/** Errors of a root this version cannot read: its configuration, registry or journal. */
const UNREADABLE_CODES = new Set(["chain-broken", "journal-chain-broken", "journal-corrupt"]);

/** `error` from the root at `path`, as `workspace-unreadable` when this version cannot read it. */
function fromWorkspace(path: string, error: unknown): unknown {
  const named = (cause: string) =>
    new ReasonedStoreError("workspace-unreadable", reasonLine(`${path}: ${cause}`));
  if (error instanceof ConfigInvalid || error instanceof RegistryInvalid) {
    return named(error.issues.join("; "));
  }
  if (error instanceof RegistryCrewUnconfigured) {
    return named(`a session of the unconfigured crew ${error.key}`);
  }
  if (error instanceof StoreError && UNREADABLE_CODES.has(error.code)) {
    return named(error.code);
  }
  return error;
}

const isFolder = (path: string) =>
  statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/**
 * The real path of the root at the folder `path`. A linked worktree reads as its main checkout when
 * that has a configuration, so a send never makes a second store in a worktree.
 */
function checkoutRoot(env: NodeJS.ProcessEnv, path: string): string {
  const real = realpathSync(path);
  if (lstatSync(join(real, ".git"), { throwIfNoEntry: false })?.isFile() !== true) {
    return real;
  }
  try {
    const main = realpathSync(repositoryRoot(systemGit(env), real));
    return existsSync(join(main, CONFIG_FILE_NAME)) ? main : real;
  } catch {
    // Without a working Git the folder is its own root.
    return real;
  }
}

/** The layout of the root at `path`: `workspace-missing` without one there. */
function workspaceLayout(env: NodeJS.ProcessEnv, path: string): Layout {
  const missing = () =>
    new ReasonedStoreError(
      "workspace-missing",
      reasonLine(`${path}: give the folder that holds ${CONFIG_FILE_NAME}`),
    );
  if (!isFolder(path)) {
    throw missing();
  }
  try {
    return loadLayout(checkoutRoot(env, path));
  } catch (error) {
    throw error instanceof ConfigMissing ? missing() : fromWorkspace(path, error);
  }
}

interface OwnRoot {
  readonly root: string;
  /** Null when this version cannot read the root. */
  readonly layout: Layout | null;
}

/** The caller's own root, or null without one. */
function ownRoot(env: NodeJS.ProcessEnv, root: string): OwnRoot | null {
  if (!isFolder(root)) {
    return null;
  }
  let path = realpathSync(root);
  try {
    path = checkoutRoot(env, root);
    return { layout: loadLayout(path), root: path };
  } catch (error) {
    return error instanceof ConfigMissing ? null : { layout: null, root: path };
  }
}

/**
 * The sender of a message to another workspace, never refused: the operator without a session
 * variable, else the session's crew in its own root, or an unknown session when its crew cannot be
 * found, so that the message never reads as the user's.
 */
function origin(io: Parameters<Handler>[0], own: OwnRoot | null): Origin | "operator" {
  const layout = own?.layout ?? undefined;
  const unknown = { crew: null, root: own?.root ?? null };
  try {
    if (sessionOf(io.env, layout) === null) {
      return "operator";
    }
    if (layout === undefined) {
      return unknown;
    }
    const actor = identifyCaller(
      registry({ clock: systemClock, env: io.env, layout }),
      io.env,
      layout,
    );
    return { crew: actor.crew!, root: layout.root };
  } catch {
    return unknown;
  }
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

/** `--to APP:WORK_ID` addresses the open item's crew. */
function addressee(context: ReturnType<typeof storeContext>, send: Addressee): Addressee {
  if (!("to" in send) || !send.to.includes(":")) {
    return send;
  }
  const item = workReference(context, send.to);
  const [repository, id] = item.split(":") as [string, string];
  const { owner } = openWorkTarget(systemGit(context.env), context.layout, { id, repository });
  return { crew: owner, item };
}

export const msgSend: Handler = async (io, root, args) => {
  let request;
  let bytes: Buffer | undefined;
  try {
    request = sendRequest(args);
    if (request.file !== undefined) {
      // A body file that cannot be read is a usage error, like any other bad argument.
      try {
        bytes = readFileSync(resolve(io.cwd, request.file));
      } catch (error) {
        throw new Usage(`--body-file ${errorMessage(error)}`, "option-value");
      }
    }
  } catch (error) {
    return usage(io, "msg send", MSG_SEND_OPTIONS, error);
  }
  try {
    let text = request.body;
    if (bytes !== undefined) {
      if (!isUtf8(bytes)) {
        throw new StoreError("invalid-body-encoding");
      }
      text = bytes.toString("utf8");
    }
    const body = text!;
    let here = root;
    if (request.workspace !== undefined) {
      const path = resolve(io.cwd, request.workspace);
      const layout = workspaceLayout(io.env, path);
      const own = ownRoot(io.env, root);
      const elsewhere = origin(io, own);
      // The own root takes a local send, except from an unknown session, which it cannot identify.
      if (
        own === null ||
        own.root !== layout.root ||
        (elsewhere !== "operator" && elsewhere.crew === null)
      ) {
        const context = workspaceContext(io, layout);
        try {
          const result = await storeSend(context, {
            ...request.send,
            ...(request.target ?? { to: rootRecipient(layout) }),
            body,
            elsewhere,
          });
          io.out(jsonLine(result));
          return EXIT_OK;
        } catch (error) {
          throw fromWorkspace(path, error);
        }
      }
      here = own.root;
    }
    // A send without --workspace, or to the caller's own root from a known session or the operator.
    const context = storeContext(io, here);
    const result = await storeSend(context, {
      ...request.send,
      ...addressee(context, request.target ?? { to: rootRecipient(context.layout) }),
      body,
    });
    io.out(jsonLine(result));
    return EXIT_OK;
  } catch (error) {
    return fail(io, error, (error) => usage(io, "msg send", MSG_SEND_OPTIONS, error));
  }
};

export const msgClose: Handler = storeVerb(
  "msg close",
  MSG_CLOSE_OPTIONS,
  (context, values, ids) => {
    const work = text(values, "work");
    const supersededBy = text(values, "superseded-by");
    const question = text(values, "question");
    return storeClose(context, ids, {
      evidence: (values.evidence as string[] | undefined) ?? [],
      ...(question === undefined ? {} : { question }),
      ...(supersededBy === undefined ? {} : { supersededBy }),
      ...(work === undefined ? {} : { work: workReference(context, work) }),
    });
  },
  "several",
  undefined,
  closeText,
);

export const msgHistory: Handler = storeVerb(
  "msg history",
  MSG_HISTORY_OPTIONS,
  (context, values) => {
    const selected = text(values, "id");
    const since = text(values, "since");
    const limit = text(values, "limit");
    if (limit !== undefined && !/^[1-9][0-9]{0,5}$/.test(limit)) {
      throw new Usage("--limit takes 1 to 999999");
    }
    return storeHistory(context, {
      ...(limit === undefined ? {} : { limit: Number(limit) }),
      ...(selected === undefined
        ? {}
        : {
            crews: historyCrews(context.layout, wellFormedAddress(selected), "address-unknown"),
          }),
      ...(since === undefined ? {} : { since: isoInstant(since) }),
    });
  },
);

/** `msg inbox [--peek]`: `--peek` lists the same messages and records nothing. */
export const inbox: Handler = storeVerb(
  "msg inbox",
  INBOX_OPTIONS,
  (context, values) => storeInbox(context, { peek: values.peek === true }),
  0,
  undefined,
  inboxText,
);

/** `msg show ID`: one message with its body and wake diagnostics, recording nothing. */
export const msgShow: Handler = storeVerb(
  "msg show",
  MSG_SHOW_OPTIONS,
  (context, _values, [id]) => storePeekMessage(context, id!),
  1,
  undefined,
  showText,
);
