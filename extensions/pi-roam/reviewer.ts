// The call of a model that reviews a work item, in the worker of a session made for it. The call is not
// a turn of the session: the model gets the prompt, without instructions or skills of the user, and one
// tool whose arguments are the report. Nothing runs a tool.
import {
  allow,
  constant,
  type contribute,
  deny,
  SessionRequests,
  until,
} from "@earendil-works/pi-roam/v1";
import {
  defineExtension,
  defineTask,
  type JsonObject,
  normalizeContext,
} from "@earendil-works/pi-roam/v1/worker";
import { SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";

import { coordinationKitPlugin, SessionWorker } from "./plugin.ts";

const TOOL = "report";
const SYSTEM =
  `Give your answer only as one call of the tool ${TOOL}, also when you are told to use no tools. ` +
  "Nobody reads text outside that call.";

/** Only a task of the harness gets the session's providers with their sign-in. */
const ReviewTask = defineTask<
  { readonly prompt: string; readonly schema: JsonObject },
  { phase: "ask" },
  JsonObject
>({
  abort: (_task, runtime, context) =>
    runtime.commit(() => ({ outcome: { status: "aborted" }, status: "terminal" }), context),
  initial: () => ({ phase: "ask" }),
  name: coordinationKitPlugin.id("review"),
  phases: {
    ask: async ({ input }, runtime, context) => {
      const { model: ref, thinkingLevel } = await runtime.agent(context);
      const model = ref && runtime.models.getModel(ref.provider, ref.modelId);
      if (!model) {
        throw new Error("the session has no model");
      }
      const { content, errorMessage, stopReason } = await runtime.models
        .streamSimple(
          model,
          normalizeContext({
            messages: [{ content: input.prompt, role: "user", timestamp: Date.now() }],
            systemPrompt: SYSTEM,
            tools: [
              {
                constrainedSampling: { strict: "prefer", type: "json_schema" },
                description: "Give the report.",
                name: TOOL,
                parameters: input.schema,
              },
            ],
          }),
          {
            maxRetries: 2,
            signal: runtime.signal,
            ...(thinkingLevel === "off" ? {} : { reasoning: thinkingLevel }),
          },
        )
        .result();
      const call = content.find((part) => part.type === "toolCall");
      const reason = `the model gave no report: ${errorMessage ?? stopReason}`;
      await runtime.commit(
        () => ({
          outcome:
            stopReason === "toolUse" && call
              ? { result: call.arguments as JsonObject, status: "completed" }
              : { error: { message: reason }, status: "failed" },
          status: "terminal",
        }),
        context,
      );
    },
  },
  version: 1,
});

export const reviewExtension = defineExtension({
  name: coordinationKitPlugin.id("review"),
  tasks: [ReviewTask],
});

/** Serve {@link SessionWorker} on the worker of a session, for the server alone. */
export function serveSession(host: Parameters<typeof contribute>[0]): void {
  host.serve(
    SessionWorker,
    ({ session }, _principal, _admitted, self) => {
      const harness = self.registry(SessionHarness);
      const requests = self.get(SessionRequests, { session });
      return {
        asks: async (_args, ctx) =>
          (await requests.page({ closed: false, limit: 1 }, ctx)).rows.length > 0,
        report: async ({ prompt, schema }, ctx) => {
          const open = (await until(harness, (value) => value !== undefined, ctx))!;
          await open.ready(ctx);
          const root = await open.durable.root(ctx);
          const task = await root.commit(
            (tx) =>
              tx.createTask(
                ReviewTask,
                { prompt, schema: schema as JsonObject },
                { ownership: { kind: "conversation" } },
              ),
            ctx,
          );
          const { outcome } = (await open.durable.waitForTask(task, ctx)).state;
          if (outcome.status !== "completed") {
            throw new Error(outcome.error?.message ?? outcome.reason ?? outcome.status);
          }
          return outcome.result;
        },
      };
    },
    {
      admit: (_params, { kind }) =>
        constant(kind === "server" ? allow({}) : deny("only the server asks this")),
    },
  );
}
