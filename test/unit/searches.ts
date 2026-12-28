import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ProviderConfig } from "@oh-my-pi/pi-coding-agent";
import { modelRow } from "../../src/catalog/models.ts";
import { PLACEHOLDER_BASE_URL, PROVIDER_ID } from "../../src/identity.ts";
import { gemini } from "../../src/protocols/gemini.ts";
import { messages } from "../../src/protocols/messages.ts";
import type { Protocol } from "../../src/protocols/protocol.ts";
import { responses } from "../../src/protocols/responses.ts";
import { webSearch } from "../../src/provider/web-search.ts";
import type { Content } from "../bench/upstream.ts";
import { claudeProtocol } from "../bench/upstream-claude.ts";
import { geminiProtocol } from "../bench/upstream-gemini.ts";
import { KEY } from "./support.ts";

// Web searches of OMP, which it only offers for models whose names it knows. They run as they are. Only what
// they take from OMP's session is replaced here: the logins and the headers of the model.

export type SearchParams = Parameters<NonNullable<ProviderConfig["webSearch"]>>[0];

export interface Search {
  protocol: Protocol;
  model: string;
  /** Where the request arrives, below the service root. */
  path: (model: string) => string;
  header: string;
  /** What a service answers that searched the web. */
  reply: (content?: Partial<Content>) => string;
}

export const PAGE = { title: "A page", url: "https://page.example/found" };
export const FOUND = "The page says so";
const found = (content: Partial<Content> = {}): Content => ({
  ...{ model: "upstream", text: FOUND, tools: [], inputTokens: 11, search: PAGE },
  ...content,
});

export const SEARCHES: Record<"Responses" | "Messages" | "Gemini", Search> = {
  Responses: {
    protocol: responses,
    model: "team/gpt-5.5",
    path: () => "/v1/responses",
    header: "authorization",
    reply(content) {
      const { text, search } = found(content);
      const annotations = [{ type: "url_citation", start_index: 0, end_index: text.length, ...search }];
      return JSON.stringify({
        output: [
          { type: "web_search_call", status: "completed", action: { type: "search", query: "anything" } },
          { type: "message", role: "assistant", content: [{ type: "output_text", text, annotations }] },
        ],
      });
    },
  },
  Messages: {
    protocol: messages,
    model: "team/claude-sonnet-5-5",
    path: () => "/v1/messages?beta=true",
    header: "authorization",
    reply: (content) => JSON.stringify(claudeProtocol.whole?.(found(content))),
  },
  Gemini: {
    protocol: gemini,
    model: "team/gemini-3-pro",
    path: (model) => `/v1beta/models/${model}:streamGenerateContent?alt=sse`,
    header: "x-goog-api-key",
    reply: (content) =>
      geminiProtocol
        .stream(found(content))
        .map(({ data }) => data)
        .join(""),
  },
};
export const NAMES = Object.keys(SEARCHES) as (keyof typeof SEARCHES)[];

const EFFORTS = { supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] };

/** `changes` stands for what OMP or the user's `modelOverrides` put on top of the row. */
export function searchModel({ protocol, model }: Search, changes: object = {}): Model<Api> {
  return buildModel({
    ...{ ...modelRow(model, EFFORTS, protocol), provider: PROVIDER_ID, baseUrl: PLACEHOLDER_BASE_URL },
    // OMP adds this to every Messages model of a custom provider.
    ...(protocol === messages ? { isOAuth: true } : {}),
    ...changes,
  } as never);
}

export interface SearchOptions extends Partial<SearchParams> {
  /** Logins of the provider. OMP takes the next one after the service has refused one. */
  keys?: (string | undefined)[];
  /** Runs when the search takes its key, so after the check at the start and before the first request. */
  onKey?: () => void;
}

export function searchParams(
  model: Model<Api>,
  { keys = [KEY], onKey, ...params }: SearchOptions = {},
): SearchParams {
  const remaining = [...keys];
  const modelRegistry = {
    getApiKey: async () => keys[0],
    resolver: () => async () => {
      onKey?.();
      return remaining.shift();
    },
    resolveModelHeaders: async ({ headers, resolveHeaders }: Model<Api>) =>
      resolveHeaders ? resolveHeaders() : headers,
  };
  const authStorage = { keys: { source: () => ({ kind: "api_key" }) }, oauth: { identity: () => undefined } };
  return {
    ...{ query: "anything", systemPrompt: "Search", model, sessionId: "session" },
    ...{ modelRegistry: { ...modelRegistry, authStorage }, authStorage },
    ...params,
  } as never;
}

/** Search as OMP does for a model of the extension. */
export const search = (model: Model<Api>, options?: SearchOptions) => webSearch(searchParams(model, options));
