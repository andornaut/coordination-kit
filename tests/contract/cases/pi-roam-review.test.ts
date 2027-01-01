// The review of a work item in the Pi Roam plugin, with the real source and stubs of Pi Roam's modules:
// the server makes a session for it and removes it, and the session's worker calls the model.
import { createRequire, registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

const STUB = `data:text/javascript,${encodeURIComponent(`
const same = (value) => value;
export const plugin = (name) => ({ id: same, name, remote: () => "session-worker" });
export const bool = same, method = same, obj = same, str = same, unknown = same, Session = same, SessionId = same;
export const SessionRequests = "requests";
export const constant = same, allow = () => true, deny = () => false;
export const defineTask = same, defineExtension = same, normalizeContext = same;
export const SessionHarness = "harness";
export const until = async (watchable) => watchable.value;
export const BACKGROUND_CONTEXT = "background";
export const sessionOf = same, withTicks = same, reportError = () => {};
export const Workspace = "workspace", OneThing = "one", Things = "things";
export const ThisDevice = { name: "device" }, SessionWorkspace = "session";
export const makeWorkspace = (things, kind, make) => things.make(make);
`)}`;

function load<T>(file: string): T {
  const hooks = registerHooks({
    resolve: (specifier, context, nextResolve) =>
      specifier.startsWith("@earendil-works/pi-roam/")
        ? { shortCircuit: true, url: STUB }
        : nextResolve(specifier, context),
  });
  try {
    const path = new URL(`../../../extensions/pi-roam/${file}`, import.meta.url);
    return createRequire(import.meta.url)(fileURLToPath(path)) as T;
  } finally {
    hooks.deregister();
  }
}

const REPORT = { findings: [], verdict: "pass" };
const SCHEMA = { type: "object" };

describe("the worker of a review", () => {
  interface Task {
    readonly phases: { ask(task: object, runtime: object, context: string): Promise<void> };
  }
  const { reviewExtension, serveSession } = load<{
    reviewExtension: { readonly tasks: readonly [Task] };
    serveSession(host: object): void;
  }>("reviewer.ts");

  /** Run the task with a model that gives the message ANSWER. */
  async function ask(answer: object) {
    const streamSimple = vi.fn<(...args: unknown[]) => object>(() => ({
      result: async () => answer,
    }));
    const { signal } = new AbortController();
    let ended: { readonly outcome: object } | undefined;
    const runtime = {
      agent: async () => ({ model: { modelId: "one", provider: "acme" }, thinkingLevel: "high" }),
      commit: async (change: () => typeof ended) => {
        ended = change();
      },
      models: { getModel: (provider: string, id: string) => ({ id, provider }), streamSimple },
      signal,
    };
    const input = { prompt: "The change.", schema: SCHEMA };
    await reviewExtension.tasks[0].phases.ask({ input }, runtime, "context");
    return { outcome: ended!.outcome, sent: streamSimple.mock.calls[0]!, signal };
  }

  it("asks the session's model once with the prompt and a tool for the report, and takes its arguments", async () => {
    const call = { arguments: REPORT, name: "report", type: "toolCall" };
    const text = { text: "No findings.", type: "text" };
    const { outcome, sent, signal } = await ask({ content: [text, call], stopReason: "toolUse" });
    expect(outcome).toEqual({ result: REPORT, status: "completed" });
    const [model, context, options] = sent;
    expect(model).toEqual({ id: "one", provider: "acme" });
    expect(context).toEqual({
      messages: [{ content: "The change.", role: "user", timestamp: expect.any(Number) }],
      systemPrompt: expect.stringContaining("the tool report"),
      tools: [expect.objectContaining({ name: "report", parameters: SCHEMA })],
    });
    expect(options).toEqual({ maxRetries: 2, reasoning: "high", signal });
  });

  it.each([
    [
      "only text",
      { content: [{ text: JSON.stringify(REPORT), type: "text" }], stopReason: "stop" },
    ],
    ["a failure", { content: [], errorMessage: "stop", stopReason: "error" }],
  ])("takes no report from %s", async (_what, answer) => {
    const message = "the model gave no report: stop";
    expect((await ask(answer)).outcome).toEqual({ error: { message }, status: "failed" });
  });

  it("answers the server alone, with the outcome of the task", async () => {
    const serve = vi.fn<(...args: unknown[]) => void>();
    serveSession({ serve });
    const [, implement, { admit }] = serve.mock.calls[0] as [
      unknown,
      (...args: unknown[]) => {
        asks(args: object, ctx: string): Promise<boolean>;
        report(args: object, ctx: string): Promise<unknown>;
      },
      { admit(params: object, principal: object): boolean },
    ];
    expect(["server", "person", "worker"].map((kind) => admit({}, { kind }))).toEqual([
      true,
      false,
      false,
    ]);
    const settle = vi.fn<() => Promise<object>>();
    const commit = (change: (tx: object) => unknown) => change({ createTask: () => 7 });
    const durable = { root: async () => ({ commit }), waitForTask: settle };
    const value = { durable, ready: async () => {} };
    const page = vi.fn<(page: object) => Promise<object>>(async () => ({ rows: [{}] }));
    const self = { get: () => ({ page }), registry: () => ({ value }) };
    const { asks, report } = implement({ session: "one" }, {}, {}, self);
    expect(await asks({}, "ctx")).toBe(true);
    expect(page).toHaveBeenCalledWith({ closed: false, limit: 1 }, "ctx");
    page.mockResolvedValueOnce({ rows: [] });
    expect(await asks({}, "ctx")).toBe(false);
    settle.mockResolvedValueOnce({ state: { outcome: { result: REPORT, status: "completed" } } });
    expect(await report({ prompt: "x", schema: SCHEMA }, "ctx")).toEqual(REPORT);
    settle.mockResolvedValueOnce({
      state: { outcome: { error: { message: "no credit" }, status: "failed" } },
    });
    await expect(report({ prompt: "x", schema: SCHEMA }, "ctx")).rejects.toThrow("no credit");
  });
});

describe("the session of a review", () => {
  const { isReview, review } = load<{
    isReview(name: string): boolean;
    review(...args: unknown[]): Promise<unknown>;
  }>("review.ts");
  const choice = { model: "one", provider: "acme", thinking: "high" };

  type Root = (body: (ctx: object) => unknown, context: string) => Promise<unknown>;

  function server(report: () => Promise<unknown>) {
    const make = vi.fn<(make: { name: string }) => object>(() => ({ workspace: "made" }));
    const removeWorkspace = vi.fn<(args: object) => Promise<void>>(async () => {});
    const members: Record<string, object> = {
      one: { thing: { value: "machine" } },
      "session-worker": { report },
      things: { make, pi: async () => "pi" },
      workspace: { removeWorkspace },
    };
    const root = vi.fn<Root>(async (body) => body({ get: async (type: string) => members[type] }));
    return { host: { root }, make, removeWorkspace };
  }

  it("has the model, and is removed after the report", async () => {
    const { host, make, removeWorkspace } = server(async () => REPORT);
    expect(await review(choice, "x", SCHEMA, host, "client")).toEqual(REPORT);
    const [made] = make.mock.calls[0]!;
    expect(made).toMatchObject({
      input: { location: { kind: "folder" }, model: choice },
      workspace: "pi",
    });
    expect(isReview(made.name)).toBe(true);
    expect(removeWorkspace.mock.calls[0]![0]).toEqual({ workspace: "made" });
  });

  it("is removed after a failure, also when the client ended the call", async () => {
    const { host, removeWorkspace } = server(async () => {
      throw new Error("cancelled");
    });
    await expect(review(choice, "x", SCHEMA, host, "client")).rejects.toThrow("cancelled");
    expect(removeWorkspace).toHaveBeenCalledOnce();
    // Only the call itself ends with the client.
    expect(host.root.mock.calls.map(([, context]) => context)).toEqual([
      "background",
      "client",
      "background",
    ]);
  });

  it("gives the report also when the session cannot be removed", async () => {
    const { host, removeWorkspace } = server(async () => REPORT);
    removeWorkspace.mockRejectedValueOnce(new Error("busy"));
    expect(await review(choice, "x", SCHEMA, host, "client")).toEqual(REPORT);
  });

  it("is told apart from a session that the user named", () => {
    expect(isReview("Coordination Kit review of mine")).toBe(false);
  });
});
