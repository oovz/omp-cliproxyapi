import { afterEach, beforeEach, expect, test } from "bun:test";
import { classifyMessage, retriable } from "@oh-my-pi/pi-ai/error";
import { setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/register-builtins";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { modelRow } from "../../src/catalog/models.ts";
import type { CatalogModel } from "../../src/catalog/request.ts";
import { PLACEHOLDER_BASE_URL, PROVIDER_ID } from "../../src/identity.ts";
import { createBinding } from "../../src/profile/binding.ts";
import { messages } from "../../src/protocols/messages.ts";
import { stream } from "../../src/provider/stream.ts";
import { claudeProtocol } from "../bench/upstream-claude.ts";
import { CONFIG, KEY, SNAPSHOT, serve, useEmptyProfile, useSession } from "./support.ts";

// Anthropic Messages requests, sent through OMP's own dispatch and adapter to a server on loopback.

const MODEL = "team/thinker";
const EFFORTS = { supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] };
const MESSAGE: Context = { messages: [{ role: "user", content: "Hello", timestamp: 0 }] };

const profile = useEmptyProfile();
const session = useSession();
beforeEach(() => setProviderHooks(PROVIDER_ID, { stream }));
afterEach(() => setProviderHooks(PROVIDER_ID, undefined));

function connect(root: string, ids = [MODEL]) {
  const binding = createBinding(root, KEY);
  const row = { api: "anthropic-messages", websockets: false, grammarTools: false };
  const rows = Object.fromEntries(ids.map((id) => [id, row]));
  profile.write(CONFIG, { baseUrl: root, routeByModelFamily: true, binding });
  profile.write(SNAPSHOT, { digest: binding.digest, mode: "family", fetchedAt: "2026-01-01", rows });
}

/** As OMP builds it from a row of the extension: it sets `isOAuth` for every Messages model of a custom provider. */
function model(id = MODEL, changes: object = {}, announced: CatalogModel = EFFORTS) {
  const row = modelRow(id, announced, messages);
  return buildModel({
    ...{ ...row, provider: PROVIDER_ID, baseUrl: PLACEHOLDER_BASE_URL, isOAuth: true, ...changes },
  } as never) as Model<Api>;
}

async function send(target = model(), options: SimpleStreamOptions = {}, context = MESSAGE) {
  let resolved = 0;
  const apiKey = () => {
    resolved += 1;
    return KEY;
  };
  try {
    const message = await streamSimple(target, context, { apiKey, ...options }).result();
    return { message, resolved };
  } catch (error) {
    return { error: error as Error, resolved };
  }
}

const reply = (text: string) => {
  const frames = claudeProtocol.stream({ model: "upstream", text, tools: [], inputTokens: 11 });
  return new Response(frames.map(({ data }) => data).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
};

/** A stand-in for CLIProxyAPI that keeps the bodies of its requests. */
function serveMessages() {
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
  await using cpa = serveMessages();
  connect(`${cpa.url}/team/v1`);
  const target = Object.freeze(
    model(MODEL, { headers: { AUTHORIZATION: "Bearer model", "X-Api-Key": "model", "x-kept": "1" } }),
  );
  Object.freeze(target.compat);
  const { message } = await send(target, {
    reasoning: "high" as never,
    headers: { "x-api-key": "call", "x-goog-api-key": "call", "cf-aig-authorization": "call" },
  });
  expect(message).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "OK" }] });
  // OMP's adapter takes one `/v1` away. The one that belongs to the address has to survive that.
  expect(cpa.requests).toEqual([{ path: "/team/v1/v1/messages?beta=true", key: `Bearer ${KEY}` }]);
  expect(cpa.bodies).toMatchObject([
    { model: MODEL, stream: true, thinking: { type: "adaptive" }, output_config: { effort: "high" } },
  ]);
  const names = [...(cpa.headers[0]?.keys() ?? [])];
  expect(names).toContain("x-kept");
  for (const name of ["x-api-key", "x-goog-api-key", "cf-aig-authorization"])
    expect(names).not.toContain(name);
  expect(session.notices).toEqual([]);
});

test.each([
  ["what OMP chose for the model", true, true],
  ["no choice", undefined, false],
])(
  "the form of the request follows %s, and the key stays in one header",
  async (_name, isOAuth, expected) => {
    await using cpa = serveMessages();
    connect(cpa.url);
    await send(model(MODEL, { isOAuth }));
    expect(cpa.requests).toEqual([
      { path: expected ? "/v1/messages?beta=true" : "/v1/messages", key: `Bearer ${KEY}` },
    ]);
    expect(cpa.headers[0]?.has("x-api-key")).toBe(false);
  },
);

test("off is sent as disabled, and a model without levels gets no control", async () => {
  await using cpa = serveMessages();
  connect(cpa.url);
  await send(model(), { disableReasoning: true });
  await send(model(MODEL, {}, {}), { disableReasoning: true });
  const controls = cpa.bodies.map(({ thinking, output_config }) => ({ thinking, output_config }));
  expect(controls).toEqual([
    { thinking: { type: "disabled" }, output_config: undefined },
    { thinking: undefined, output_config: undefined },
  ]);
});

test("for merged models, the one picked by the level is checked and sent, and off adds no field", async () => {
  await using cpa = serveMessages();
  const effortRouting = { off: "pair", low: "pair-thinking", high: "pair-thinking" };
  const thinking = { mode: "anthropic-adaptive", efforts: ["low", "high"], effortRouting };
  const pair = Object.freeze(model("pair", { thinking }));
  Object.freeze(pair.compat);
  connect(cpa.url, ["pair", "pair-thinking"]);
  await send(pair, { reasoning: "high" as never });
  await send(pair, { reasoning: "high" as never, disableReasoning: true });
  await send(pair, { reasoning: "high" as never, forceReasoningOff: true });
  await send(pair);
  const sent = ["pair-thinking", "pair", "pair", "pair"];
  expect(cpa.bodies.map((body) => body.model)).toEqual(sent);
  const [high, ...off] = cpa.bodies.map(({ thinking, output_config }) => ({ thinking, output_config }));
  expect(high).toMatchObject({ thinking: { type: "adaptive" }, output_config: { effort: "high" } });
  const nothing = { thinking: undefined, output_config: undefined };
  expect(off).toEqual([nothing, nothing, nothing]);

  // Only the other one of the pair is listed, so the check must not be about the name that OMP shows.
  connect(cpa.url, ["pair"]);
  const { error } = await send(pair, { reasoning: "high" as never });
  expect(error?.message).toContain("does not contain this model");
  connect(cpa.url, ["pair-thinking"]);
  expect((await send(pair, { reasoning: "high" as never })).message?.stopReason).toBe("stop");
  expect(cpa.bodies.map((body) => body.model)).toEqual([...sent, "pair-thinking"]);
});

const failed = async (target: Model<Api>, root: string) => {
  const direct = { ...(target as Model<"anthropic-messages">), baseUrl: `${root}/v1` };
  const { errorMessage, errorStatus, errorId } = await streamAnthropic(direct, MESSAGE, {
    ...{ apiKey: KEY, isOAuth: true, maxHttpAttempts: 1, acceptEmptyResponse: true },
    fetch: (input, init) => fetch(input, { ...init, redirect: "manual" }),
  }).result();
  return { errorMessage, errorStatus, errorId };
};

const upstream = { type: "error", error: { type: "x", message: "Reason from upstream" } };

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
  expect(message).toMatchObject(await failed(model(), cpa.url));
});

test("a request that is stopped halfway names the reason, and OMP does not repeat it", async () => {
  await using old = serveMessages();
  await using current = serveMessages();
  connect(old.url);
  const { message, resolved } = await send(model(), { onPayload: () => connect(current.url) });
  expect(message).toMatchObject({
    stopReason: "error",
    errorMessage:
      "The CLIProxyAPI connection changed during this request, so nothing more was sent. Send the message again.",
  });
  expect(session.notices).toEqual([message?.errorMessage ?? ""]);
  expect([old.requests, current.requests, resolved]).toEqual([[], [], 1]);
  expect(retriable(classifyMessage(message as never))).toBe(false);
});

test("a lost connection keeps its own description, and OMP judges it as without the extension", async () => {
  const lost = Object.assign(new Error("The socket connection was closed unexpectedly."), {
    code: "ECONNRESET",
  });
  connect("http://127.0.0.1:9");
  const fetch = () => Promise.reject(lost);
  const { message } = await send(model(), { fetch });
  expect(message).toMatchObject({ stopReason: "error", errorMessage: lost.message });
  const direct = { ...(model() as Model<"anthropic-messages">), baseUrl: "http://127.0.0.1:9/v1" };
  const options = { apiKey: KEY, isOAuth: true, maxHttpAttempts: 1, acceptEmptyResponse: true, fetch };
  const alone = await streamAnthropic(direct, MESSAGE, options).result();
  expect(alone.errorMessage).toBe("Connection error.");
  const judged = [message, alone].map((reply) => retriable(classifyMessage(reply as never)));
  expect(judged).toEqual([true, true]);
  expect(session.notices).toEqual([]);
});

test("a server that cannot be reached is described by OMP", async () => {
  const closed = serveMessages();
  await closed[Symbol.asyncDispose]();
  connect(closed.url);
  const { message } = await send();
  expect(message?.errorMessage).toContain("connection refused");
});

test("cancelling stays a cancellation", async () => {
  const cancel = new AbortController();
  await using cpa = serve(() => {
    cancel.abort();
    return new Promise<Response>(() => {});
  });
  connect(cpa.url);
  const { message, resolved } = await send(model(), { signal: cancel.signal });
  expect(message?.stopReason).toBe("aborted");
  expect([cpa.requests.length, resolved]).toEqual([1, 1]);
  expect(session.notices).toEqual([]);
});
