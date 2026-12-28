import type { GoogleOptions } from "@oh-my-pi/pi-ai/providers/google";
import { streamGoogle } from "@oh-my-pi/pi-ai/providers/register-builtins";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { readableErrors } from "../http/bare-errors.ts";
import { Refusal } from "../refusal.ts";
import { requestText } from "../text/request.ts";
import { isMerged, realModelId } from "./merged-models.ts";
import { type Protocol, UNKNOWN_MAX_TOKENS } from "./protocol.ts";

export const gemini: Protocol = {
  api: "google-generative-ai",
  owners: ["google", "antigravity"],
  thinking: {
    mode: "google-level",
    levels: ["minimal", "low", "medium", "high", "xhigh"],
    suppressWhenOff: true,
  },
  requiresMaxTokens: false,
  compat: () => undefined,
  sending: {
    basePath: "/v1beta",
    modelId(model, { thinking }: GoogleOptions) {
      // The options no longer contain OMP's name of the level, but every level of a pair asks the same model.
      const id = realModelId(model, thinking?.enabled ? model.thinking?.efforts[0] : undefined);
      if (CHANGES_PATH.test(id)) throw new Refusal(requestText.unsafeModelId);
      return id;
    },
    stream({ model, context, options, modelId }) {
      const { thinking, maxTokens, ...others } = options as GoogleOptions & typeof options;
      return streamGoogle({ ...(model as Model<"google-generative-ai">), id: modelId }, context, {
        ...others,
        maxTokens: leavesOutLimit(model, maxTokens) ? undefined : maxTokens,
        // For a pair, choosing the first model already turns reasoning off, and it may not know the field.
        thinking: isMerged(model) && !thinking?.enabled ? undefined : thinking,
        fetch: readableErrors(options.fetch),
      });
    },
  },
};

/**
 * The adapter puts the model ID into the path as it is. These would lead to another path, or could behind a
 * reverse proxy: a query, a fragment, anything already encoded, a backslash, which URLs turn into a slash,
 * control characters, which URLs drop, and dot segments.
 */
const CHANGES_PATH = /[?#%\\\p{Cc}]|(^|\/)\.{1,2}(\/|$)/u;

/**
 * Whether a request leaves out this output limit, because it only stands in for an unknown one. The adapter
 * does not know the field for that. Another limit then comes from the user or from OMP itself and is sent.
 */
export const leavesOutLimit = ({ omitMaxOutputTokens }: Model<Api>, limit: number | null | undefined) =>
  omitMaxOutputTokens === true && limit === UNKNOWN_MAX_TOKENS;
