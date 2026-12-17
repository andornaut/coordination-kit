// The `msg` verbs. Identity comes from the session binding: `msg inbox` and `msg peek` without an
// ID need a session, and a plain shell writes as the operator. `msg send` alone names its sender
// explicitly with `--from`, and has its own exit codes for unattended senders: 0 stored or
// duplicate, 2 usage, 3 a permanent refusal printed as one `{"error":CODE}` line on stderr, and
// 1 anything unexpected or transient, which a retry may clear.
import { isUtf8 } from "node:buffer";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { AddressError, parseAddress } from "../../core/address.ts";
import {
  EXIT_INVALID,
  EXIT_OK,
  EXIT_REFUSED,
  EXIT_USAGE,
  type Handler,
  type Io,
} from "../../core/cli/io.ts";
import { systemGit } from "../../core/git.ts";
import { addressedRoles } from "../../store/addresses.ts";
import {
  MESSAGE_KEY,
  storeClose,
  storeHistory,
  storeInbox,
  storePeek,
  storePeekMessage,
  storeSend,
  storeTransfer,
} from "../../store/messages/service.ts";
import { type MessageLink, StoreError } from "../../store/types.ts";
import { openWorkTransferTarget } from "../../work/live.ts";
import {
  errorMessage,
  isoInstant,
  parseOptions,
  required,
  text,
  Usage,
  usageHint,
  type Values,
} from "../args.ts";
import { storeContext, storeVerb, workReference } from "./context.ts";

export const MSG_SEND_OPTIONS = {
  body: { type: "string" },
  "body-file": { type: "string" },
  from: { type: "string" },
  key: { type: "string" },
  link: { multiple: true, type: "string" },
  to: { type: "string" },
} as const;

export const MSG_CLOSE_OPTIONS = {
  also: { multiple: true, type: "string" },
  evidence: { multiple: true, type: "string" },
  question: { type: "string" },
  "superseded-by": { type: "string" },
  work: { type: "string" },
} as const;

export const MSG_TRANSFER_OPTIONS = {
  acceptance: { type: "string" },
  evidence: MSG_CLOSE_OPTIONS.evidence,
  to: { type: "string" },
} as const;

/** `id` is the optional ADDRESS positional. */
export const MSG_HISTORY_OPTIONS = {
  id: { type: "string" },
  limit: { type: "string" },
  since: { type: "string" },
} as const;

export const INBOX_OPTIONS = { all: { type: "boolean" } } as const;

export const MSG_PEEK_OPTIONS = { id: { type: "string" } } as const;

/** A well-formed address, or a usage error. */
export function wellFormedAddress(value: string, options: { readonly all?: boolean } = {}): string {
  try {
    parseAddress(value, options);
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
    const at = value.indexOf("=");
    if (at <= 0 || at === value.length - 1) {
      throw new Usage(undefined, "option-value");
    }
    return { kind: value.slice(0, at), ref: value.slice(at + 1) };
  });
}

/** Refusals a retry may clear: a busy or unavailable store or registry. */
const TRANSIENT: ReadonlySet<string> = new Set([
  "journal-busy",
  "registry-unavailable",
  "store-unavailable",
]);

function sendUsage(io: Io, error: unknown): number {
  const hint = usageHint("msg send", MSG_SEND_OPTIONS, error);
  io.err(`coordination-kit: invalid_store_options (msg send)\n${hint}`);
  return EXIT_USAGE;
}

function sendRequest(args: readonly string[]) {
  const { values } = parseOptions(MSG_SEND_OPTIONS, args);
  for (const [name, value] of Object.entries(values as Values)) {
    const entries = Array.isArray(value) ? value : [value];
    if (entries.some((entry) => typeof entry === "string" && entry.trim() === "")) {
      throw new Usage(undefined, { kind: "blank", name });
    }
  }
  const file = text(values, "body-file");
  const body = text(values, "body");
  if ((file === undefined) === (body === undefined)) {
    throw new Usage("give exactly one of --body or --body-file", { kind: "missing", name: "body" });
  }
  const key = text(values, "key");
  if (key !== undefined && !MESSAGE_KEY.test(key)) {
    throw new Usage(undefined, "option-value");
  }
  const from = text(values, "from");
  return {
    body,
    file,
    send: {
      links: links(values),
      to: wellFormedAddress(required(values, "to")),
      ...(from === undefined ? {} : { from: wellFormedAddress(from) }),
      ...(key === undefined ? {} : { key }),
    },
  };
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
    return sendUsage(io, error);
  }
  try {
    const context = storeContext(io, root);
    let text = request.body;
    if (bytes !== undefined) {
      if (!isUtf8(bytes)) {
        throw new StoreError("invalid-body-encoding");
      }
      text = bytes.toString("utf8");
    }
    const result = await storeSend(context, { ...request.send, body: text! });
    io.out(`${JSON.stringify(result)}\n`);
    return EXIT_OK;
  } catch (error) {
    if (error instanceof StoreError && !TRANSIENT.has(error.code)) {
      io.err(`${JSON.stringify({ error: error.code })}\n`);
      return EXIT_REFUSED;
    }
    const reason = error instanceof StoreError ? error.code : errorMessage(error);
    io.err(`coordination-kit: ${reason}\n`);
    return EXIT_INVALID;
  }
};

export const msgClose: Handler = storeVerb(
  "msg close",
  MSG_CLOSE_OPTIONS,
  (context, values, [id]) => {
    const work = text(values, "work");
    const supersededBy = text(values, "superseded-by");
    const question = text(values, "question");
    const additional = (values.also as string[] | undefined) ?? [];
    if (additional.length > 0 && question !== undefined) {
      throw new Usage();
    }
    if (additional.length > 0 && supersededBy === undefined) {
      throw new Usage(undefined, { kind: "missing", name: "superseded-by" });
    }
    return storeClose(
      context,
      id!,
      {
        evidence: (values.evidence as string[] | undefined) ?? [],
        ...(question === undefined ? {} : { question }),
        ...(supersededBy === undefined ? {} : { supersededBy }),
        ...(work === undefined ? {} : { work: workReference(context, work) }),
      },
      additional,
    );
  },
  1,
);

export const msgTransfer: Handler = storeVerb(
  "msg transfer",
  MSG_TRANSFER_OPTIONS,
  (context, values, [id]) => {
    const target = required(values, "to");
    const split = target.indexOf(":");
    const kind = target.slice(0, split);
    const ref = target.slice(split + 1);
    const evidence = values.evidence as string[] | undefined;
    if (
      split <= 0 ||
      ref === "" ||
      (kind !== "work" && kind !== "question" && kind !== "message")
    ) {
      throw new Usage();
    }
    if (evidence === undefined || evidence.length === 0) {
      throw new Usage(undefined, { kind: "missing", name: "evidence" });
    }
    const acceptance = text(values, "acceptance");
    return storeTransfer(
      context,
      (store, roles, work) =>
        openWorkTransferTarget(store, systemGit(context.env), context.layout, roles, work),
      id!,
      {
        ...(acceptance === undefined ? {} : { acceptance }),
        evidence,
        kind,
        ref: kind === "work" ? workReference(context, ref) : ref,
      },
    );
  },
  1,
);

export const msgHistory: Handler = storeVerb(
  "msg history",
  MSG_HISTORY_OPTIONS,
  (context, values) => {
    const selected = text(values, "id");
    const since = text(values, "since");
    const limit = text(values, "limit");
    if (limit !== undefined && !/^[1-9][0-9]{0,5}$/.test(limit)) {
      throw new Usage();
    }
    const all = { all: true };
    return storeHistory(context, {
      ...(limit === undefined ? {} : { limit: Number(limit) }),
      ...(selected === undefined
        ? {}
        : {
            roles: addressedRoles(
              context.layout,
              [wellFormedAddress(selected, all)],
              "unknown-address",
              all,
            ),
          }),
      ...(since === undefined ? {} : { since: isoInstant(since) }),
    });
  },
);

export const inbox: Handler = storeVerb("msg inbox", INBOX_OPTIONS, (context, values) =>
  storeInbox(context, { all: values.all === true }),
);

export const msgPeek: Handler = storeVerb("msg peek", MSG_PEEK_OPTIONS, (context, values) => {
  const id = text(values, "id");
  return id === undefined ? storePeek(context) : storePeekMessage(context, id);
});
