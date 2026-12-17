import { isUtf8 } from "node:buffer";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { Handler } from "../../core/cli/io.ts";
import { systemGit } from "../../core/git.ts";
import {
  storeDone,
  storeHistory,
  storeInbox,
  storePeek,
  storePeekMessage,
  storeSend,
  storeStatus,
  storeTransfer,
} from "../../store/messages/service.ts";
import { type MessageLink, StoreError } from "../../store/types.ts";
import { approvedWorkTransferTarget } from "../../work/live.ts";
import { CALLER, callerOf, isoInstant, required, text, Usage, type Values } from "../args.ts";
import { storeVerb } from "./context.ts";

export const MSG_SEND_OPTIONS = {
  ...CALLER,
  body: { type: "string" },
  "body-file": { type: "string" },
  id: { type: "string" },
  intent: { type: "string" },
  link: { multiple: true, type: "string" },
  role: { type: "string" },
  to: { type: "string" },
} as const;

export const MSG_DONE_OPTIONS = {
  ...CALLER,
  also: { multiple: true, type: "string" },
  evidence: { multiple: true, type: "string" },
  question: { type: "string" },
  role: { type: "string" },
  "superseded-by": { type: "string" },
  work: { type: "string" },
} as const;

export const MSG_TRANSFER_OPTIONS = {
  acceptance: { type: "string" },
  evidence: MSG_DONE_OPTIONS.evidence,
  "native-id": { type: "string" },
  role: { type: "string" },
  to: { type: "string" },
} as const;

export const MSG_STATUS_OPTIONS = {} as const;

export const MSG_HISTORY_OPTIONS = {
  limit: { type: "string" },
  role: { type: "string" },
  since: { type: "string" },
} as const;

export const INBOX_OPTIONS = {
  ...CALLER,
  all: { type: "boolean" },
  role: { type: "string" },
} as const;

export const MSG_PEEK_OPTIONS = {
  ...CALLER,
  id: { type: "string" },
  role: { type: "string" },
} as const;

function messageCaller(values: Values) {
  const role = text(values, "role");
  const caller = callerOf(values);
  if (role !== undefined && (caller.nativeId !== undefined || caller.worker !== undefined)) {
    throw new Usage("--role cannot be combined with --native-id or --worker");
  }
  return { ...caller, ...(role === undefined ? {} : { role }) };
}

function links(values: Values): MessageLink[] {
  return ((values.link as string[] | undefined) ?? []).map((value) => {
    const at = value.indexOf("=");
    if (at <= 0 || at === value.length - 1) {
      throw new Usage();
    }
    return { kind: value.slice(0, at), ref: value.slice(at + 1) };
  });
}

export const msgSend: Handler = storeVerb("msg send", MSG_SEND_OPTIONS, (context, values) => {
  const file = text(values, "body-file");
  const inline = text(values, "body");
  const intent = text(values, "intent") ?? "queue";
  if (
    (file === undefined) === (inline === undefined) ||
    (intent !== "queue" && intent !== "unblock")
  ) {
    throw new Usage();
  }
  const caller = messageCaller(values);
  const parsedLinks = links(values);
  const to = required(values, "to");
  let body = inline;
  if (file !== undefined) {
    const bytes = readFileSync(resolve(context.cwd, file));
    if (!isUtf8(bytes)) {
      throw new StoreError("invalid-body-encoding");
    }
    body = bytes.toString("utf8");
  }
  const id = text(values, "id");
  return storeSend(context, caller, {
    body: body!,
    intent,
    links: parsedLinks,
    to,
    ...(id === undefined ? {} : { id }),
  });
});

export const msgDone: Handler = storeVerb(
  "msg done",
  MSG_DONE_OPTIONS,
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
    return storeDone(
      context,
      messageCaller(values),
      id!,
      {
        evidence: (values.evidence as string[] | undefined) ?? [],
        ...(question === undefined ? {} : { question }),
        ...(supersededBy === undefined ? {} : { supersededBy }),
        ...(work === undefined ? {} : { work }),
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
      messageCaller(values),
      (store, roles, work) =>
        approvedWorkTransferTarget(store, systemGit(context.env), context.layout, roles, work),
      id!,
      { ...(acceptance === undefined ? {} : { acceptance }), evidence, kind, ref },
    );
  },
  1,
);

export const msgStatus: Handler = storeVerb(
  "msg status",
  MSG_STATUS_OPTIONS,
  (context, _values, [id]) => storeStatus(context, id!),
  1,
);

export const msgHistory: Handler = storeVerb(
  "msg history",
  MSG_HISTORY_OPTIONS,
  (context, values) => {
    const role = text(values, "role");
    const since = text(values, "since");
    const limit = text(values, "limit");
    if (limit !== undefined && !/^[1-9][0-9]{0,5}$/.test(limit)) {
      throw new Usage();
    }
    return storeHistory(context, {
      ...(limit === undefined ? {} : { limit: Number(limit) }),
      ...(role === undefined ? {} : { role }),
      ...(since === undefined ? {} : { since: isoInstant(since) }),
    });
  },
);

export const inbox: Handler = storeVerb("msg inbox", INBOX_OPTIONS, (context, values) =>
  storeInbox(context, messageCaller(values), { all: values.all === true }),
);

export const msgPeek: Handler = storeVerb("msg peek", MSG_PEEK_OPTIONS, (context, values) => {
  const id = text(values, "id");
  const caller = messageCaller(values);
  // One exact message needs no caller; the listing reads the caller's role.
  if (id !== undefined && Object.keys(caller).length > 0) {
    throw new Usage();
  }
  return id === undefined ? storePeek(context, caller) : storePeekMessage(context, id);
});
