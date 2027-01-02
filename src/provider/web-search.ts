import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { clampThinkingLevelForModel } from "@oh-my-pi/pi-catalog/model-thinking";
import type { ProviderConfig } from "@oh-my-pi/pi-coding-agent";
import { requireConnection } from "../connection/current.ts";
import { announced } from "../notices.ts";
import { gemini, requireSafeId } from "../protocols/gemini.ts";
import { realModelId } from "../protocols/merged-models.ts";
import { Refusal } from "../refusal.ts";
import { requestText } from "../text/request.ts";
import { checkedFetch, withoutKeys } from "./request-options.ts";
import { requireRoute } from "./route.ts";

type WebSearch = NonNullable<ProviderConfig["webSearch"]>;
type SearchParams = Parameters<WebSearch>[0];

/**
 * OMP lets models with a known name search the web. Without this hook it would send the search itself, past
 * every check of the connection. The search is still OMP's own. It takes the key from OMP once more, and
 * after a 401 also that of another login, so what counts is the check of every request in `fetch`.
 */
export const webSearch: WebSearch = async (params) => {
  let search: () => ReturnType<WebSearch>;
  try {
    search = await prepare(params);
  } catch (error) {
    throw announced(error);
  }
  // From here on `fetch` tells the user about a refusal.
  return search();
};

async function prepare(params: SearchParams): Promise<() => ReturnType<WebSearch>> {
  const { model, modelRegistry, sessionId, signal } = params;
  const key = await modelRegistry.getApiKey(model, sessionId, { signal });
  const connection = requireConnection(key);
  const { sending, modelId } = requireRoute(connection, model, () => askedModel(params));
  const engine = await hostSearch(model);
  return () =>
    engine.search({
      ...params,
      model: {
        ...model,
        // One of OMP's searches reads the first, one prefers the second, and one chooses by itself again.
        id: modelId,
        requestModelId: modelId,
        baseUrl: connection.root + sending.basePath,
        headers: undefined,
        resolveHeaders: async (signal) => withoutKeys(await modelRegistry.resolveModelHeaders(model, signal)),
      },
      fetch: checkedFetch(model, params.fetch, connection, key),
    });
}

/** For merged models, the one that a message with the same level would ask. */
function askedModel({ model, thinkingLevel }: SearchParams): string {
  // OMP's searches fit the level to the model like this. Whatever is no level, such as "off", gives undefined.
  const id = realModelId(model, clampThinkingLevelForModel(model, thinkingLevel as Effort | undefined));
  // OMP's Gemini search puts the ID into its address as it is.
  if (model.api === gemini.api) requireSafeId(id);
  return id;
}

/**
 * The search that OMP itself would use for this model. It lies deep inside OMP and can move with any version,
 * so it is only loaded here: without it everything else still works.
 */
async function hostSearch({ webSearch }: Model<Api>) {
  try {
    const { getGroundedSearchProvider } = await import("@oh-my-pi/pi-coding-agent/web/search/provider");
    if (webSearch) return await getGroundedSearchProvider(webSearch);
  } catch {
    // The error would only name a path inside OMP.
  }
  throw new Refusal(requestText.noWebSearch);
}
