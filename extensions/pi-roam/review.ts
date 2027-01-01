// The call of a model that reviews a work item. It is no session: the model gets the prompt, without
// instructions or skills of the user, and one tool whose arguments are the report. Nothing runs a tool.
import { type Context, withTicks, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { type ModelProvider, SessionModels } from "@earendil-works/pi-roam/v1/providers";
import {
  type Api,
  clampThinkingLevel,
  type InterfaceHolder,
  loadProvider,
  type Model,
  normalizeContext,
} from "@earendil-works/pi-roam/v1/server";
import type { nearestDefaults } from "@earendil-works/pi-roam/v1/server/sessions";

type Root = Parameters<typeof nearestDefaults>[1];

const TOOL = "report";
const SYSTEM =
  `Give your answer only as one call of the tool ${TOOL}, also when you are told to use no tools. ` +
  "Nobody reads text outside that call.";

/**
 * Prepare the call of the model CHOICE, which new sessions in WORKSPACE are offered. The returned function
 * makes it with PROMPT and returns the report in the form of the JSON schema SCHEMA.
 */
export async function reviewCall(
  choice: ModelChoice,
  workspace: WorkspaceId,
  asProvider: InterfaceHolder<typeof ModelProvider>,
  ctx: Root,
) {
  const { model, provider: thing } = choice;
  const offered = withTicks(await ctx.get(SessionModels, { agents: "new", workspace }), "worker");
  const held = await asProvider({ thing, workspace }, ctx);
  const provider = await loadProvider(held.info.value.providerType);
  if (!offered || !held.authorize || !provider) {
    throw new Error(`the server lets no plugin call the model ${model}`);
  }
  const definition = (await offered.definition({ model, provider: thing }, ctx)) as Model<Api>;
  const { auth, env } = await held.authorize({}, ctx).catch((error: { code?: unknown }) => {
    // Only a session's worker learns the revision that such a request must name.
    throw error.code === "pi.providers.needs-model"
      ? new Error(
          `the provider of ${model} has its own address, headers, models or key command, with which only ` +
            "sessions can call it; name a model of a provider without these",
        )
      : error;
  });
  const level = clampThinkingLevel(definition, choice.thinking);
  return async (prompt: string, schema: object, { abortSignal }: Context): Promise<unknown> => {
    const { content, errorMessage, stopReason } = await provider
      .streamSimple(
        { ...definition, baseUrl: auth.baseUrl ?? definition.baseUrl, provider: provider.id },
        normalizeContext({
          messages: [{ content: prompt, role: "user", timestamp: Date.now() }],
          systemPrompt: SYSTEM,
          tools: [
            {
              constrainedSampling: { strict: "prefer", type: "json_schema" },
              description: "Give the report.",
              name: TOOL,
              parameters: schema,
            },
          ],
        }),
        {
          maxRetries: 2,
          ...(level === "off" ? {} : { reasoning: level }),
          ...(auth.apiKey === undefined ? {} : { apiKey: auth.apiKey }),
          ...(auth.headers === undefined ? {} : { headers: auth.headers }),
          ...(env === undefined ? {} : { env }),
          ...(abortSignal === undefined ? {} : { signal: abortSignal }),
        },
      )
      .result();
    const call = content.find((part) => part.type === "toolCall");
    if (stopReason !== "toolUse" || !call) {
      throw new Error(`the model gave no report: ${errorMessage ?? stopReason}`);
    }
    return call.arguments;
  };
}
