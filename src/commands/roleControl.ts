// Trusted embedding boundary. CK never infers continuous external control from a file.
import { dirname, join, relative } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";

import type { Handler } from "../core/cli/io.ts";
import { isRecord } from "../core/encoding/pyjson.ts";
import { withClosedAdmission } from "../core/files/roleAdmission.ts";
import { checkObject, Issues } from "../core/validate.ts";
import { READ_ONLY_CLOCK } from "../store/db.ts";
import {
  type CutoverLease,
  type CutoverRequest,
  openRoleContinuation,
  selectRoleCutover,
} from "../store/roleCutover.ts";
import { pinnedEvidence } from "../store/roleEvidence.ts";
import { ensure, type JournalHead, type JsonObject, StoreError } from "../store/types.ts";
import { inbox, msgStatus } from "./store/messages.ts";
import { decisionList, holdList, questionList } from "./store/questions.ts";
import { generationIo } from "./store/selected.ts";

export type RoleCutoverOperationV1 =
  | { readonly kind: "select" | "verify" }
  | { readonly kind: "read"; readonly argv: readonly string[] };

interface Audit {
  readonly schema: 1;
  readonly epoch: string;
  readonly admissionSha256: string;
  readonly approvalSha256: string;
  readonly drainSha256: string;
  readonly mappingSha256: string;
  readonly registryRevision: number;
  readonly selectorSha256: string;
  readonly sourceHead: JournalHead;
}

export type RoleCutoverResultV1 = Audit &
  (
    | { readonly kind: "select"; readonly phase: "selected" }
    | { readonly kind: "verify"; readonly head: JournalHead }
    | { readonly kind: "read"; readonly head: JournalHead; readonly result: JsonObject }
  );

const READERS = new Map<string, Handler>([
  ["decision list", decisionList],
  ["hold list", holdList],
  ["msg inbox", inbox],
  ["msg status", msgStatus],
  ["question list", questionList],
]);

export function validateCutover(request: CutoverRequest, operation: RoleCutoverOperationV1) {
  const issues = new Issues();
  checkObject(
    issues,
    "/request",
    { required: ["schema", "root", "plan", "approval", "drain", "lockFile"] },
    request,
  );
  checkObject(
    issues,
    "/operation",
    { required: operation?.kind === "read" ? ["kind", "argv"] : ["kind"] },
    operation,
  );
  issues.throwIfAny("role cutover");
  ensure(
    request.schema === 1 && ["select", "verify", "read"].includes(operation.kind),
    "cutover-schema",
  );
  for (const key of ["approval", "drain"] as const) {
    checkObject(issues, `/${key}`, { required: ["file", "expected"] }, request[key]);
  }
  issues.throwIfAny("role cutover");
  if (operation.kind === "read") {
    const { argv } = operation;
    ensure(
      Array.isArray(argv) &&
        argv.length >= 2 &&
        Array.from(argv).every((word) => typeof word === "string") &&
        READERS.has(argv.slice(0, 2).join(" ")) &&
        !argv[0]!.includes(" ") &&
        !argv[1]!.includes(" ") &&
        (argv[1] !== "inbox" || argv.includes("--peek")) &&
        !argv.includes("--include-body"),
      "cutover-command-unsupported",
    );
  }
}

async function read(view: ReturnType<typeof openRoleContinuation>, argv: readonly string[]) {
  const handler = READERS.get(argv.slice(0, 2).join(" "));
  ensure(handler, "cutover-command-unsupported");
  let output = "",
    error = "";
  const io = generationIo(
    {
      cwd: view.layout.root,
      env: {},
      err: (text) => (error += text),
      out: (text) => (output += text),
    },
    view,
  );
  const code = await handler(io, view.layout.root, argv.slice(2));
  if (code !== 0) {
    const reason = /^coordination-kit: ([a-z-]+)\n$/.exec(error)?.[1];
    throw new StoreError(reason ?? "cutover-read-refused");
  }
  const result: unknown = JSON.parse(output);
  ensure(isRecord(result) && result.schema === 1, "cutover-read-invalid");
  return result as JsonObject;
}

export function cutoverDirectory(request: CutoverRequest) {
  const directory = dirname(request.lockFile);
  ensure(
    join(directory, "control.lock") === request.lockFile &&
      [request.root, request.plan.directory].every((base) =>
        relative(base, directory).startsWith("../"),
      ),
    "cutover-lock",
  );
  return directory;
}

/** The owner holds admission across calls and crashes. This lock serializes individual calls. */
export async function runRoleCutoverV1(
  provider: CutoverLease,
  input: CutoverRequest,
  action: RoleCutoverOperationV1,
): Promise<RoleCutoverResultV1> {
  const request = structuredClone(input);
  const operation = structuredClone(action);
  validateCutover(request, operation);
  ensure(typeof provider?.current === "function", "cutover-lease");
  const directory = cutoverDirectory(request);
  return withClosedAdmission(directory, async (check): Promise<RoleCutoverResultV1> => {
    const drain = pinnedEvidence(request.plan.directory, request.root, "drain", request.drain);
    const lease: CutoverLease = {
      current() {
        const witness = provider.current();
        const closed = check();
        ensure(
          isRecord(drain) &&
            closed.admissionSha256 === drain.admissionSha256 &&
            closed.epoch === drain.epoch &&
            equal(closed.consumers, drain.consumers),
          "cutover-admission",
        );
        return witness;
      },
    };
    const context = { clock: READ_ONLY_CLOCK, env: {} };
    if (operation.kind === "select") {
      const selected = selectRoleCutover(context, lease, request);
      return { ...selected, kind: "select" };
    }
    const view = openRoleContinuation(context, lease, request, "inspect");
    try {
      const head = view.store.verify().head;
      const result = operation.kind === "read" ? await read(view, operation.argv) : undefined;
      return view.publish((): RoleCutoverResultV1 =>
        result === undefined
          ? { ...view.audit, head, kind: "verify" }
          : { ...view.audit, head, kind: "read", result },
      );
    } finally {
      view.store.close();
    }
  });
}
