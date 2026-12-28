import type { GoogleOptions } from "@oh-my-pi/pi-ai/providers/google";
import { streamGoogle } from "@oh-my-pi/pi-ai/providers/register-builtins";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { readableErrors } from "../http/bare-errors.ts";
import { announced } from "../notices.ts";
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
      requireSafeId(id);
      return id;
    },
    stream({ model, context, options, modelId }) {
      const { thinking, maxTokens, fetch, ...others } = options as GoogleOptions & typeof options;
      return streamGoogle(model as Model<"google-generative-ai">, context, {
        ...others,
        maxTokens: leavesOutLimit(model, maxTokens) ? undefined : maxTokens,
        // For a pair, choosing the first model already turns reasoning off, and it may not know the field.
        thinking: isMerged(model) && !thinking?.enabled ? undefined : thinking,
        fetch: readableErrors(askFor(modelId, model, fetch)),
      });
    },
  },
};

/**
 * OMP puts the model ID into the path as it is, for messages and for searches. These would lead to another path, or could behind a
 * reverse proxy: a query, a fragment, anything already encoded, a backslash, which URLs turn into a slash,
 * control characters, which URLs drop, and dot segments.
 */
const CHANGES_PATH = /[?#%\\\p{Cc}]|(^|\/)\.{1,2}(\/|$)/u;

/** Throws a Refusal if a request with this model ID would go to another address. */
export function requireSafeId(id: string): void {
  if (CHANGES_PATH.test(id)) throw new Refusal(requestText.unsafeModelId);
}

/**
 * The adapter does not choose between merged models: it asks the one that OMP shows. This puts the one that
 * was chosen and checked into the address of every request, also of one that continues a reply.
 * Changing the ID of the model instead would be simpler, but then replies carry the other ID. OMP takes them
 * for replies of another model and no longer makes room when a conversation has become too long.
 */
export function askFor(chosen: string, { baseUrl, id }: Model<Api>, fetch: FetchImpl): FetchImpl {
  const addressOf = (name: string) => `${baseUrl}/models/${name}:streamGenerateContent?alt=sse`;
  return async (input, init) => {
    if (String(input) !== addressOf(id)) throw announced(new Refusal(requestText.unexpectedAddress));
    return fetch(addressOf(chosen), init);
  };
}

/**
 * Whether a request leaves out this output limit, because it only stands in for an unknown one. The adapter
 * does not know the field for that. Another limit then comes from the user or from OMP itself and is sent.
 */
export const leavesOutLimit = ({ omitMaxOutputTokens }: Model<Api>, limit: number | null | undefined) =>
  omitMaxOutputTokens === true && limit === UNKNOWN_MAX_TOKENS;
