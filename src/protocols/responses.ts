import type { OpenAIResponsesOptions } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/register-builtins";
import type { Model } from "@oh-my-pi/pi-ai/types";
import { realModelId, withoutOffValue } from "./merged-models.ts";
import { OFF_AS_NONE, type Protocol } from "./protocol.ts";

// Standard Responses stops after a refused WebSocket upgrade (403). The Codex adapter would send
// the message over SSE anyway. Using the standard adapter also means no `persistent` reasoning.
export const responses: Protocol = {
  api: "openai-responses",
  // The default, so it needs no exception.
  owners: [],
  thinking: { mode: "effort", levels: ["minimal", "low", "medium", "high", "xhigh", "max"] },
  requiresMaxTokens: false,
  compat: (model, reasoning) => ({
    // Explicit in both directions, because OMP otherwise decides by the name of the model.
    supportsConfigurationUpdate: model.supports_reasoning_effort_updates === true,
    ...(reasoning ? OFF_AS_NONE : undefined),
  }),
  sending: {
    basePath: "/v1",
    modelId(model, options: OpenAIResponsesOptions) {
      const off = options.disableReasoning || options.forceReasoningOff;
      return realModelId(model, off ? undefined : options.reasoning);
    },
    stream({ model, context, options: given, modelId, row }) {
      const options: OpenAIResponsesOptions = given;
      return streamOpenAIResponses(
        {
          ...withoutOffValue(model as Model<"openai-responses">),
          // The adapter does not choose between merged models itself.
          requestModelId: modelId,
          // Despite its name, this decides the format of every tool that has a grammar, and of its calls in
          // the history. Explicit in both directions, so that only the current model list counts.
          applyPatchToolType: row.grammarTools ? "freeform" : undefined,
        },
        context,
        {
          ...options,
          // OMP asks for a WebSocket only if its own setting is on. A no has to be explicit: the adapter
          // otherwise follows a preference in the user's model settings, and it opens a WebSocket for a single
          // message if there is no session state, as in subagents that run in a worker thread.
          preferWebsockets:
            options.preferWebsockets === true && row.websockets && options.providerSessionState !== undefined,
        },
      );
    },
  },
};
