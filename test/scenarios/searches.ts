import { expect } from "bun:test";
import type { Bench, Channel } from "../bench/index.ts";
import type { MessageFacts } from "../bench/record.ts";
import type { IncomingCall, Reply } from "../bench/upstream.ts";
import type { RpcTurn } from "../drivers/index.ts";

// Web searches of OMP over the protocols that have one.

/** OMP lets only models search whose names it knows, so these cannot be called anything. */
export const SEARCHES = [
  {
    name: "Responses",
    channel: { kind: "codex", models: [{ name: "gpt-5.5", alias: "team/gpt-5.5" }] },
    path: "/v1/responses",
    key: "authorization",
    tool: "web_search",
  },
  {
    name: "Messages",
    channel: { kind: "claude", models: [{ name: "claude-sonnet-5-5", alias: "team/claude-sonnet-5-5" }] },
    path: "/v1/messages?beta=true",
    key: "authorization",
    tool: "web_search_20250305",
  },
  {
    name: "Gemini",
    channel: { kind: "gemini", models: [{ name: "gemini-3-pro", alias: "team/gemini-3-pro" }] },
    path: "/v1beta/models/team/gemini-3-pro:streamGenerateContent?alt=sse",
    key: "x-goog-api-key",
    tool: "googleSearch",
  },
] as const satisfies { name: string; channel: Channel; path: string; key: string; tool: string }[];
type Search = (typeof SEARCHES)[number];

export const SEARCH_CHANNELS = SEARCHES.map(({ channel }) => channel as Channel);
export const modelOf = ({ channel }: Search) => channel.models[0].alias;
export const PAGE = { title: "A page", url: "https://page.example/found" };
export const FOUND = "The page says so";

/** OMP otherwise asks services on the internet first, which need no key and never see CLIProxyAPI. */
export const ONLY_CONFIGURED = { "providers.webKeyless": false };

/** The call with which the model of a conversation starts OMP's search. */
export const SEARCH_CALL = { name: "web_search", arguments: { query: "anything" } };

const HOSTED = new Set<string | undefined>(SEARCHES.map(({ tool }) => tool));
/** Only a search asks for the search of the service. A conversation declares a function of the same name. */
export const isSearch = ({ body }: Pick<MessageFacts, "body">) =>
  body?.tools.some(({ type }) => HOSTED.has(type)) === true;

/** The model of the conversation calls OMP's search once, and `answer` is what the search itself gets. */
export function searchOnce(bench: Bench, answer: Reply = { text: FOUND, search: PAGE }) {
  let called = false;
  const respond = ({ record }: IncomingCall): Reply => {
    if (isSearch(record)) return answer;
    if (called) return {};
    called = true;
    return { tools: [SEARCH_CALL] };
  };
  for (const upstream of Object.values(bench.upstreams)) upstream.respond(respond);
}

/** What the search gave back to the model of the conversation. */
export function result({ frames }: RpcTurn): string {
  const ends = frames.filter(({ type }) => type === "tool_execution_end");
  expect(ends).toMatchObject([{ toolName: "web_search" }]);
  const { content = [] } = (ends[0]?.result ?? {}) as { content?: { text: string }[] };
  return content.map(({ text }) => text).join("");
}
