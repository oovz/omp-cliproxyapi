import { afterEach, beforeEach, expect, test } from "bun:test";
import { classifyMessage, retriable } from "@oh-my-pi/pi-ai/error";
import { setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/register-builtins";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { modelRow } from "../../src/catalog/models.ts";
import { PLACEHOLDER_BASE_URL, PROVIDER_ID } from "../../src/identity.ts";
import { createBinding } from "../../src/profile/binding.ts";
import { chat } from "../../src/protocols/chat.ts";
import { stream } from "../../src/provider/stream.ts";
import { CONFIG, KEY, SNAPSHOT, serve, useEmptyProfile, useSession } from "./support.ts";

// Chat Completions requests, sent through OMP's own dispatch and adapter to a server on loopback.

const MODEL = "team/writer";
const EFFORTS = { supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] };
const MESSAGE: Context = { messages: [{ role: "user", content: "Hello", timestamp: 0 }] };

const profile = useEmptyProfile();
const session = useSession();
beforeEach(() => setProviderHooks(PROVIDER_ID, { stream }));
afterEach(() => setProviderHooks(PROVIDER_ID, undefined));

function connect(root: string, ids = [MODEL]) {
  const binding = createBinding(root, KEY);
  const row = { api: "openai-completions", websockets: false, grammarTools: false };
  const rows = Object.fromEntries(ids.map((id) => [id, row]));
  profile.write(CONFIG, { baseUrl: root, routeByModelFamily: true, binding });
  profile.write(SNAPSHOT, { digest: binding.digest, mode: "family", fetchedAt: "2026-01-01", rows });
}

/** `changes` stands for what OMP or the user's `modelOverrides` put on top of the row. */
function model(id = MODEL, { compat, ...changes }: { compat?: object; [field: string]: unknown } = {}) {
  const row = modelRow(id, EFFORTS, chat);
  return buildModel({
    ...{ ...row, provider: PROVIDER_ID, baseUrl: PLACEHOLDER_BASE_URL, ...changes },
    compat: { ...row.compat, ...compat },
  } as never) as Model<Api>;
}

async function send(target = model(), options: SimpleStreamOptions = {}) {
  let resolved = 0;
  const apiKey = () => {
    resolved += 1;
    return KEY;
  };
  try {
    const message = await streamSimple(target, MESSAGE, { apiKey, ...options }).result();
    return { message, resolved };
  } catch (error) {
    return { error: error as Error, resolved };
  }
}

const reply = (text: string) => {
  const chunk = { id: "c", object: "chat.completion.chunk", created: 1, model: "upstream" };
  const send = (choice: object) =>
    `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, finish_reason: null, ...choice }] })}\n\n`;
  const body = [
    send({ delta: { role: "assistant", content: text } }),
    send({ delta: {}, finish_reason: "stop" }),
    "data: [DONE]\n\n",
  ].join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
};

/** A stand-in for CLIProxyAPI that keeps the bodies of its requests. */
function serveChat() {
  const bodies: Record<string, unknown>[] = [];
  const headers: Headers[] = [];
  const server = serve(async (_path, request) => {
    headers.push(request.headers);
    bodies.push((await request.json()) as Record<string, unknown>);
    return reply("OK");
  });
  return Object.assign(server, { bodies, headers });
}

test("a message goes to the confirmed address with the confirmed key and the complete model ID", async () => {
  await using cpa = serveChat();
  connect(`${cpa.url}/team/v1`);
  const target = model(MODEL, { headers: { AUTHORIZATION: "Bearer model", "x-kept": "1" } });
  const { message } = await send(target, {
    reasoning: "high" as never,
    headers: { "X-Api-Key": "call", "x-goog-api-key": "call", "cf-aig-authorization": "call" },
  });
  expect(message).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "OK" }] });
  expect(cpa.requests).toEqual([{ path: "/team/v1/v1/chat/completions", key: `Bearer ${KEY}` }]);
  expect(cpa.bodies).toMatchObject([{ model: MODEL, stream: true, reasoning_effort: "high" }]);
  // CLIProxyAPI announced no output limit, so the stand-in for it must not be sent.
  expect(Object.keys(cpa.bodies[0] ?? {}).filter((name) => name.startsWith("max_"))).toEqual([]);
  const names = [...(cpa.headers[0]?.keys() ?? [])];
  expect(names).toContain("x-kept");
  for (const name of ["x-api-key", "x-goog-api-key", "cf-aig-authorization"])
    expect(names).not.toContain(name);
  expect(session.notices).toEqual([]);
});

test("for merged models, the one picked by the level is checked and sent", async () => {
  await using cpa = serveChat();
  const effortRouting = { off: "pair", low: "pair-thinking", high: "pair-thinking" };
  const pair = model("pair", { thinking: { mode: "effort", efforts: ["low", "high"], effortRouting } });
  connect(cpa.url, ["pair", "pair-thinking"]);
  await send(pair, { reasoning: "high" as never });
  await send(pair, { reasoning: "high" as never, disableReasoning: true });
  await send(pair, { reasoning: "high" as never, forceReasoningOff: true });
  await send(pair);
  const sent = ["pair-thinking", "pair", "pair", "pair"];
  expect(cpa.bodies.map((body) => body.model)).toEqual(sent);
  expect(cpa.bodies.map((body) => body.reasoning_effort)).toEqual(["high", undefined, undefined, undefined]);

  // Only the other one of the pair is listed, so the check must not be about the name that OMP shows.
  connect(cpa.url, ["pair"]);
  const { error } = await send(pair, { reasoning: "high" as never });
  expect(error?.message).toContain("does not contain this model");
  connect(cpa.url, ["pair-thinking"]);
  expect((await send(pair, { reasoning: "high" as never })).message?.stopReason).toBe("stop");
  expect(cpa.bodies.map((body) => body.model)).toEqual([...sent, "pair-thinking"]);
});

test("off is sent as none", async () => {
  await using cpa = serveChat();
  connect(cpa.url);
  await send(model(), { disableReasoning: true });
  expect(cpa.bodies).toMatchObject([{ model: MODEL, reasoning_effort: "none" }]);
});

test.each<[string, object]>([
  ["always", { extraBody: { model: "other/model" } }],
  ["while it reasons", { whenThinking: { extraBody: { model: "other/model" } } }],
])("settings that replace the model ID %s stop the message without a request", async (_name, compat) => {
  await using cpa = serveChat();
  connect(cpa.url, [MODEL, "other/model"]);
  const target = model(MODEL, { compat });
  const { error, message, resolved } = await send(target, { reasoning: "high" as never });
  expect(message).toBeUndefined();
  for (const part of ['"model"', '"extraBody"', '"modelOverrides"']) expect(error?.message).toContain(part);
  expect(session.notices).toEqual([error?.message ?? ""]);
  expect([cpa.requests, resolved]).toEqual([[], 1]);
  expect(retriable(classifyMessage({ errorMessage: error?.message }))).toBe(false);

  // Without the extension OMP does send the other ID.
  const direct = { ...(target as Model<"openai-completions">), baseUrl: `${cpa.url}/v1` };
  await streamOpenAICompletions(direct, MESSAGE, { apiKey: KEY, reasoning: "high" }).result();
  expect(cpa.bodies).toMatchObject([{ model: "other/model" }]);
});

test("other additions of the user to the request are sent", async () => {
  await using cpa = serveChat();
  connect(cpa.url);
  const { message } = await send(model(MODEL, { compat: { extraBody: { top_k: 5 } } }));
  expect(message?.stopReason).toBe("stop");
  expect(cpa.bodies).toMatchObject([{ model: MODEL, top_k: 5 }]);
});

const upstream = { error: { message: "Reason from upstream", type: "x", code: "y" } };

test.each<[number, unknown, string, "key"?]>([
  [401, { error: "Invalid API key" }, "401", "key"],
  [401, upstream, "Reason from upstream"],
  [403, upstream, "Reason from upstream"],
  [408, upstream, "Reason from upstream"],
  [429, upstream, "Reason from upstream"],
  [500, upstream, "Reason from upstream"],
  [503, upstream, "Reason from upstream"],
  [529, upstream, "Reason from upstream"],
  [307, "", "307"],
])("HTTP %i with %j reaches OMP once and unchanged", async (...row) => {
  const [status, body, reason] = row;
  await using cpa = serve(() =>
    Response.json(body, { status, headers: { "retry-after": "7", location: "/elsewhere" } }),
  );
  connect(cpa.url);
  const { message } = await send();
  expect(cpa.requests).toHaveLength(1);
  expect(message).toMatchObject({ stopReason: "error", errorStatus: status });
  expect(message?.errorMessage).toContain(reason);
  expect(session.notices).toEqual(row[3] ? [expect.stringContaining("rejected the API key")] : []);

  // The same answer without the extension. Its fetch does not follow the redirect either.
  const direct = { ...(model() as Model<"openai-completions">), baseUrl: `${cpa.url}/v1` };
  const { errorMessage, errorStatus, errorId } = await streamOpenAICompletions(direct, MESSAGE, {
    ...{ apiKey: KEY, maxHttpAttempts: 1, acceptEmptyResponse: true },
    fetch: (input, init) => fetch(input, { ...init, redirect: "manual" }),
  }).result();
  expect(message).toMatchObject({ errorMessage, errorStatus, errorId });
});
