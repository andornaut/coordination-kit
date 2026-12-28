// The `msg` verbs. Identity comes from the calling session: `msg list` needs one, and a plain
// shell writes as the operator. `msg send` alone names its sender explicitly with `--from`; a
// duplicate send exits 0 like a stored one. `msg send --workspace PATH` writes into the store of
// another root on this machine and attempts the wake there, under that root's registry and pause.
import { isUtf8 } from "node:buffer";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import { parseAddress } from "../../core/address.ts";
import { EXIT_OK, type Handler, print } from "../../core/cli/io.ts";
import { rootAt } from "../../core/cli/root.ts";
import {
  CONFIG_FILE_NAME,
  ConfigInvalid,
  ConfigMissing,
  type Layout,
  loadLayout,
} from "../../core/configuration/layout.ts";
import { systemGit } from "../../core/git.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import { RegistryInvalid, RegistryRoleUnconfigured } from "../../registry/store.ts";
import { historyAddresses, rootRecipient } from "../../store/addresses.ts";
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
  workspace: { type: "string" },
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
  const workspace = text(values, "workspace");
  const to = text(values, "to");
  if (to === undefined && workspace === undefined) {
    throw new Usage("--to is required");
  }
  const harness = text(values, "harness");
  if (harness !== undefined && (to === undefined || to.includes(":"))) {
    throw new Usage("--harness needs --to with a project or role");
  }
  const linked = links(values);
  // A work item lives in the sender's root, which the other workspace's commands do not read.
  if (
    workspace !== undefined &&
    (from !== undefined || to?.includes(":") === true || linked.some(isWork))
  ) {
    throw new Usage(
      "--workspace takes an optional --to ADDRESS, and no --from, PROJECT:WORK_ID or work link",
    );
  }
  const target: Addressee | undefined =
    to === undefined
      ? undefined
      : {
          to: to.includes(":") ? to : wellFormedAddress(to),
          ...(harness === undefined ? {} : { harness: harnessName(harness) }),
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
  const path = realpathSync(root);
  try {
    return { layout: loadLayout(path), root: path };
  } catch (error) {
    return error instanceof ConfigMissing ? null : { layout: null, root: path };
  }
}

/**
 * The sender of a message to another workspace, never refused: the operator without a session
 * variable, else the session's role in its own root, or a session without a known role when it cannot
 * be found, so that the message never reads as the user's.
 */
function origin(io: Parameters<Handler>[0], own: OwnRoot | null): Origin | "operator" {
  const layout = own?.layout ?? undefined;
  const unknown = { address: null, root: own?.root ?? null, session: null };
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
    return {
      address: actor.address!,
      root: layout.root,
      session: (actor as SessionActor).session,
    };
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

/** Why a caller has no role: it sends as a session without one. */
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
    let here = root;
    if (request.workspace !== undefined) {
      const path = resolve(io.cwd, request.workspace);
      const layout = workspaceLayout(io.env, path);
      const own = ownRoot(io.env, root);
      const elsewhere = origin(io, own);
      // The own root takes a local send, except from a session whose role it cannot identify.
      if (
        own === null ||
        own.root !== layout.root ||
        (elsewhere !== "operator" && elsewhere.address === null)
      ) {
        const context = workspaceContext(io, layout);
        try {
          const result = await storeSend(context, {
            ...request.send,
            ...(request.target ?? { to: rootRecipient(layout) }),
            body,
            elsewhere,
          });
          print(io, result, (sent) => sendText(sent, sessionLookup(layout.root)));
          return EXIT_OK;
        } catch (error) {
          throw fromWorkspace(path, error);
        }
      }
      here = own.root;
    }
    // A send without --workspace, or to the caller's own root from a known session or the operator.
    const context = storeContext(io, here);
    const send = {
      ...request.send,
      ...addressee(context, request.target ?? { to: rootRecipient(context.layout) }),
      body,
    };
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
        { ...send, elsewhere: { address: null, root: context.layout.root, session: null } },
      );
    }
    print(io, result, (sent) => sendText(sent, sessionLookup(here)));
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
