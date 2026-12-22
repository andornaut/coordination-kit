// The `msg` verbs. Identity comes from the calling session: `msg inbox` needs one, and a plain
// shell writes as the operator. `msg send` alone names its sender explicitly with `--from`; a
// duplicate send exits 0 like a stored one.
import { isUtf8 } from "node:buffer";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { AddressError, parseAddress } from "../../core/address.ts";
import { EXIT_OK, type Handler, jsonLine } from "../../core/cli/io.ts";
import { systemGit } from "../../core/git.ts";
import { historyCrews } from "../../store/addresses.ts";
import {
  type Addressee,
  MESSAGE_KEY,
  storeClose,
  storeHistory,
  storeInbox,
  storePeekMessage,
  storeSend,
  storeTransfer,
} from "../../store/messages/service.ts";
import { type MessageLink, StoreError } from "../../store/types.ts";
import { openWorkTarget } from "../../work/live.ts";
import {
  errorMessage,
  fail,
  isoInstant,
  parseOptions,
  refuseBlankValues,
  text,
  Usage,
  usage,
  type Values,
} from "../args.ts";
import { storeContext, storeVerb, workReference } from "./context.ts";

export const MSG_SEND_OPTIONS = {
  body: { type: "string" },
  "body-file": { type: "string" },
  broadcast: { type: "string" },
  "default-crew": { type: "boolean" },
  from: { type: "string" },
  key: { type: "string" },
  link: { multiple: true, type: "string" },
  session: { type: "string" },
  to: { type: "string" },
} as const;

export const MSG_CLOSE_OPTIONS = {
  acceptance: { type: "string" },
  also: { multiple: true, type: "string" },
  continue: { type: "string" },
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
  const given = (["to", "broadcast", "session"] as const).filter(
    (name) => values[name] !== undefined,
  );
  if (given.length !== 1) {
    throw new Usage("give exactly one of --to, --broadcast or --session", {
      kind: "missing",
      name: "to",
    });
  }
  const to = text(values, "to");
  const defaultCrew = values["default-crew"] === true;
  if (defaultCrew && (to === undefined || to.includes(":") || parseAddress(to).crew !== null)) {
    throw new Usage("--default-crew needs --to APP", "option-value");
  }
  const session = text(values, "session");
  const broadcast = text(values, "broadcast");
  const target: Addressee =
    session !== undefined
      ? { session }
      : broadcast !== undefined
        ? { broadcast: wellFormedAddress(broadcast) }
        : {
            to: to!.includes(":") ? to! : wellFormedAddress(to!),
            ...(defaultCrew ? { defaultCrew } : {}),
          };
  return {
    body,
    file,
    send: {
      links: links(values),
      ...(from === undefined ? {} : { from: wellFormedAddress(from) }),
      ...(key === undefined ? {} : { key }),
    },
    target,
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
    const context = storeContext(io, root);
    let text = request.body;
    if (bytes !== undefined) {
      if (!isUtf8(bytes)) {
        throw new StoreError("invalid-body-encoding");
      }
      text = bytes.toString("utf8");
    }
    const result = await storeSend(context, {
      ...request.send,
      ...addressee(context, request.target),
      body: text!,
    });
    io.out(jsonLine(result));
    return EXIT_OK;
  } catch (error) {
    return fail(io, error, (error) => usage(io, "msg send", MSG_SEND_OPTIONS, error));
  }
};

/**
 * `msg close ID --continue KIND:REF`: continue a taken message in live work, a pending
 * question or a successor message.
 */
function continueMessage(
  context: ReturnType<typeof storeContext>,
  id: string,
  values: Values,
  target: string,
) {
  const split = target.indexOf(":");
  const kind = target.slice(0, split);
  const ref = target.slice(split + 1);
  const evidence = values.evidence as string[] | undefined;
  if (split <= 0 || ref === "" || (kind !== "work" && kind !== "question" && kind !== "message")) {
    throw new Usage("--continue must be work:[APP:]WORK_ID, question:ID or message:ID");
  }
  for (const name of ["work", "superseded-by", "question", "also"]) {
    if (values[name] !== undefined) {
      throw new Usage(`--continue cannot be combined with --${name}`);
    }
  }
  if (evidence === undefined || evidence.length === 0) {
    throw new Usage("--continue needs --evidence", { kind: "missing", name: "evidence" });
  }
  const acceptance = text(values, "acceptance");
  return storeTransfer(
    context,
    (work) =>
      openWorkTarget(
        systemGit(context.env),
        context.layout,
        work,
        "message-transfer-target-not-live",
      ),
    id,
    {
      ...(acceptance === undefined ? {} : { acceptance }),
      evidence,
      kind,
      ref: kind === "work" ? workReference(context, ref) : ref,
    },
  );
}

export const msgClose: Handler = storeVerb(
  "msg close",
  MSG_CLOSE_OPTIONS,
  (context, values, [id]) => {
    const target = text(values, "continue");
    if (target !== undefined) {
      return continueMessage(context, id!, values, target);
    }
    if (values.acceptance !== undefined) {
      throw new Usage("--acceptance needs --continue", { kind: "missing", name: "continue" });
    }
    const work = text(values, "work");
    const supersededBy = text(values, "superseded-by");
    const question = text(values, "question");
    const additional = (values.also as string[] | undefined) ?? [];
    if (additional.length > 0 && question !== undefined) {
      throw new Usage("--also cannot be combined with --question");
    }
    if (additional.length > 0 && supersededBy === undefined) {
      throw new Usage("--also needs --superseded-by", { kind: "missing", name: "superseded-by" });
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
export const inbox: Handler = storeVerb("msg inbox", INBOX_OPTIONS, (context, values) =>
  storeInbox(context, { peek: values.peek === true }),
);

/** `msg show ID`: one message with its body and wake diagnostics, recording nothing. */
export const msgShow: Handler = storeVerb(
  "msg show",
  MSG_SHOW_OPTIONS,
  (context, _values, [id]) => storePeekMessage(context, id!),
  1,
);
