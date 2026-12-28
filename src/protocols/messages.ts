import type { AnthropicOptions } from "@oh-my-pi/pi-ai/providers/anthropic";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/register-builtins";
import type { AssistantMessage, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { Refusal } from "../refusal.ts";
import { isMerged } from "./merged-models.ts";
import type { Protocol } from "./protocol.ts";

export const messages: Protocol = {
  api: "anthropic-messages",
  owners: ["anthropic"],
  thinking: { mode: "anthropic-adaptive", levels: ["low", "medium", "high", "xhigh", "max"] },
  requiresMaxTokens: true,
  // Without this, "off" reaches CLIProxyAPI as the level "low". A model without levels gets no control field.
  compat: (_model, reasoning) => (reasoning ? { disabledThinking: "disabled" } : undefined),
  sending: {
    // OMP's adapter takes one `/v1` away before it adds its path. So this must stay, also if the service root
    // ends in `/v1` itself.
    basePath: "/v1",
    // OMP has already chosen between merged models.
    modelId: (model, options: AnthropicOptions) => options.requestModelId ?? model.id,
    stream({ model, context, options, modelId }) {
      return keepingReasons(options.fetch, (fetch) =>
        streamAnthropic(withoutOffControl(model as Model<"anthropic-messages">), context, {
          ...options,
          fetch,
          requestModelId: modelId,
          // OMP does this itself before it calls the adapter, but not for providers with a hook of their own.
          isOAuth: (options as AnthropicOptions).isOAuth ?? model.isOAuth,
        }),
      );
    },
  },
};

/** For a pair, choosing the first model already turns reasoning off, and it may not know the control. */
function withoutOffControl(model: Model<"anthropic-messages">): Model<"anthropic-messages"> {
  if (!isMerged(model)) return model;
  return { ...model, compat: { ...model.compat, disabledThinking: "omit" } };
}

/** All that OMP's adapter says about an error of `fetch`, unless it recognizes the kind of network failure. */
const NO_REASON = "Connection error.";

/**
 * OMP's adapter hides what `fetch` throws behind "Connection error.", unlike those of the other protocols.
 * The user would not learn why the extension stopped a request, and OMP's session would send the message
 * again, because it takes every connection error for a passing one.
 */
function keepingReasons(
  original: FetchImpl,
  send: (fetch: FetchImpl) => AssistantMessageEventStream,
): AssistantMessageEventStream {
  let failure: unknown;
  const reply = send(async (input, init) => {
    failure = undefined;
    try {
      return await original(input, init);
    } catch (error) {
      failure = error;
      throw error;
    }
  });
  const explained = new AssistantMessageEventStream();
  const forward = async () => {
    try {
      for await (const event of reply) {
        explained.push(
          event.type === "error" ? { ...event, error: withReason(event.error, failure) } : event,
        );
      }
      explained.end();
    } catch (error) {
      explained.fail(error);
    }
  };
  void forward();
  return explained;
}

function withReason(message: AssistantMessage, failure: unknown): AssistantMessage {
  if (message.stopReason !== "error") return message;
  // Without the old `errorId`, OMP judges the new text and finds nothing that would pass by itself.
  if (failure instanceof Refusal) return { ...message, errorMessage: failure.message, errorId: undefined };
  if (failure instanceof Error && message.errorMessage === NO_REASON) {
    return { ...message, errorMessage: failure.message };
  }
  return message;
}
