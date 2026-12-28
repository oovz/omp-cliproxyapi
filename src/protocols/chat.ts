import type { OpenAICompletionsOptions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/register-builtins";
import type { Model } from "@oh-my-pi/pi-ai/types";
import { Refusal } from "../refusal.ts";
import { requestText } from "../text/request.ts";
import { realModelId, withoutOffValue } from "./merged-models.ts";
import { OFF_AS_NONE, type Protocol } from "./protocol.ts";

export const chat: Protocol = {
  api: "openai-completions",
  owners: ["moonshot"],
  thinking: { mode: "effort", levels: ["minimal", "low", "medium", "high", "xhigh", "max"] },
  requiresMaxTokens: false,
  compat: (_model, reasoning) => ({
    // Without a stated format OMP sends several extra requests to find it out.
    thinkingFormat: "openai",
    ...(reasoning ? OFF_AS_NONE : undefined),
  }),
  sending: {
    basePath: "/v1",
    modelId(model, options: OpenAICompletionsOptions) {
      const { compat } = model as Model<"openai-completions">;
      // The adapter copies these fields over the finished request, past the check of the model.
      for (const { extraBody } of [compat, compat.whenThinking ?? {}]) {
        if (extraBody && "model" in extraBody) throw new Refusal(requestText.modelReplaced);
      }
      // The adapter chooses between merged models itself, by the same rule.
      return realModelId(model, options.disableReasoning ? undefined : options.reasoning);
    },
    stream({ model, context, options }) {
      return streamOpenAICompletions(withoutOffValue(model as Model<"openai-completions">), context, options);
    },
  },
};
