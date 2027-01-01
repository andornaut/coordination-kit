// The model call that reviews a work item in the Pi Roam plugin, with the real source and a stubbed server.
import { createRequire, registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

import { expect, it, vi } from "vitest";

const PROVIDER = Symbol.for("coordination-kit.pi-roam-review.provider");
const PEER_STUB = `data:text/javascript,${encodeURIComponent(`
export const SessionModels = "models";
export const withTicks = (held) => held;
export const clampThinkingLevel = (model, level) => (model.levels.includes(level) ? level : "off");
export const normalizeContext = (context) => context;
export const loadProvider = async (id) => Reflect.get(globalThis, Symbol.for("${PROVIDER.description}"))[id];
`)}`;

type Call = (prompt: string, schema: object, context: object) => Promise<unknown>;
type ReviewCall = (
  choice: object,
  workspace: string,
  asProvider: () => Promise<object>,
  ctx: object,
) => Promise<Call>;

function loadReviewCall(): ReviewCall {
  const hooks = registerHooks({
    resolve: (specifier, context, nextResolve) =>
      specifier.startsWith("@earendil-works/pi-roam/")
        ? { shortCircuit: true, url: PEER_STUB }
        : nextResolve(specifier, context),
  });
  try {
    const path = fileURLToPath(new URL("../../../extensions/pi-roam/review.ts", import.meta.url));
    return (createRequire(import.meta.url)(path) as { reviewCall: ReviewCall }).reviewCall;
  } finally {
    hooks.deregister();
  }
}

const reviewCall = loadReviewCall();
const REPORT = { findings: [], verdict: "pass" };
const SCHEMA = { type: "object" };
const AUTH = { auth: { apiKey: "synthetic", baseUrl: "https://own.test" }, env: { REGION: "x" } };

/** Review with a model that gives the message ANSWER, of a provider whose sign-in is AUTHORIZE. */
async function review(answer: object, authorize = async (): Promise<object> => AUTH) {
  const streamSimple = vi.fn<(...args: unknown[]) => object>(() => ({
    result: async () => answer,
  }));
  Reflect.set(globalThis, PROVIDER, { acme: { id: "acme", streamSimple } });
  const held = { authorize, info: { value: { providerType: "acme" } } };
  const definition = async () => ({ baseUrl: "https://usual.test", id: "one", levels: ["high"] });
  const { signal } = new AbortController();
  const call = await reviewCall(
    { model: "one", provider: "thing", thinking: "high" },
    "pi",
    async () => held,
    { get: async () => ({ definition }) },
  );
  const report = await call("The change.", SCHEMA, { abortSignal: signal });
  return { report, sent: streamSimple.mock.calls[0]!, signal };
}

it("asks the model once with the prompt and a tool for the report, and takes its arguments", async () => {
  const call = { arguments: REPORT, name: "report", type: "toolCall" };
  const text = { text: "No findings.", type: "text" };
  const { report, sent, signal } = await review({ content: [text, call], stopReason: "toolUse" });
  expect(report).toEqual(REPORT);
  const [model, context, options] = sent;
  expect(model).toMatchObject({ baseUrl: "https://own.test", id: "one", provider: "acme" });
  expect(context).toEqual({
    messages: [{ content: "The change.", role: "user", timestamp: expect.any(Number) }],
    systemPrompt: expect.stringContaining("the tool report"),
    tools: [expect.objectContaining({ name: "report", parameters: SCHEMA })],
  });
  expect(options).toMatchObject({ apiKey: "synthetic", env: { REGION: "x" }, reasoning: "high" });
  expect((options as { signal: unknown }).signal).toBe(signal);
});

it.each([
  ["only text", { content: [{ text: JSON.stringify(REPORT), type: "text" }], stopReason: "stop" }],
  ["a failure", { content: [], errorMessage: "stop", stopReason: "error" }],
])("takes no report from %s", async (_what, answer) => {
  await expect(review(answer)).rejects.toThrow("the model gave no report: stop");
});

it("says why it cannot call the model of a configured provider", async () => {
  const authorize = async () => {
    throw Object.assign(new Error("update"), { code: "pi.providers.needs-model" });
  };
  await expect(review({}, authorize)).rejects.toThrow("only sessions can call it");
});
