import { afterEach, beforeEach, expect, test } from "bun:test";
import { createServer, type ServerResponse } from "node:http";
import { classifyMessage, retriable } from "@oh-my-pi/pi-ai/error";
import { setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/register-builtins";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, AssistantMessageEvent, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { modelRow } from "../../src/catalog/models.ts";
import { discoverModels } from "../../src/catalog/refresh.ts";
import type { SnapshotRow } from "../../src/catalog/snapshot.ts";
import { PLACEHOLDER_BASE_URL, PROVIDER_ID } from "../../src/identity.ts";
import { createBinding } from "../../src/profile/binding.ts";
import { responses } from "../../src/protocols/responses.ts";
import { observedFetch } from "../../src/provider/observed-fetch.ts";
import { stream } from "../../src/provider/stream.ts";
import { cutAfterFlush, listen } from "../bench/http.ts";
import { CONFIG, KEY, OTHER_KEY, SNAPSHOT, serve, useEmptyProfile, useSession } from "./support.ts";

// Requests go through OMP's own dispatch and adapter to a server on loopback. Only OMP's session is missing,
// so what it would do next is read from OMP's own classifier.

const MODEL = "team/coder";
const ROW: SnapshotRow = { api: "openai-responses", websockets: true, grammarTools: true };
const levels = (...efforts: string[]) => ({
  supported_reasoning_levels: efforts.map((effort) => ({ effort })),
});

const profile = useEmptyProfile();
const session = useSession();
beforeEach(() => setProviderHooks(PROVIDER_ID, { stream }));
afterEach(() => {
  setProviderHooks(PROVIDER_ID, undefined);
  setRuntimeProviderRule(PROVIDER_ID, undefined);
});

function connect(root: string, rows: Record<string, object> = { [MODEL]: ROW }, key = KEY) {
  const binding = createBinding(root, key);
  profile.write(CONFIG, { baseUrl: root, binding });
  profile.write(SNAPSHOT, { digest: binding.digest, mode: "default", fetchedAt: "2026-01-01", rows });
}

function model(id = MODEL, changes: object = {}): Model<Api> {
  const row = modelRow(id, levels("low", "high"), responses);
  return buildModel({ ...row, provider: PROVIDER_ID, baseUrl: PLACEHOLDER_BASE_URL, ...changes } as never);
}

const MESSAGE: Context = { messages: [{ role: "user", content: "Hello", timestamp: 0 }] };

/** Send a conversation. Counts how often OMP asks for a key, because it asks again when it wants to repeat. */
async function send(
  target = model(),
  options: SimpleStreamOptions = {},
  meanwhile?: (events: AsyncIterable<AssistantMessageEvent>) => Promise<void>,
  context = MESSAGE,
) {
  let resolved = 0;
  const apiKey = () => {
    resolved += 1;
    return KEY;
  };
  try {
    const events = streamSimple(target, context, { apiKey, ...options });
    await meanwhile?.(events);
    return { message: await events.result(), resolved };
  } catch (error) {
    return { error: error as Error, resolved };
  }
}

const event = (type: string, fields: object) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
const TEXT = { id: "m", type: "message", role: "assistant" };
const started =
  event("response.created", { response: { id: "r", status: "in_progress", output: [] } }) +
  event("response.output_item.added", { output_index: 0, item: { ...TEXT, content: [] } }) +
  event("response.content_part.added", {
    ...{ item_id: "m", output_index: 0, content_index: 0 },
    part: { type: "output_text", text: "", annotations: [] },
  }) +
  event("response.output_text.delta", { item_id: "m", output_index: 0, content_index: 0, delta: "Half" });
const output = [
  { ...TEXT, status: "completed", content: [{ type: "output_text", text: "Half", annotations: [] }] },
];
const finished =
  event("response.output_item.done", { output_index: 0, item: output[0] }) +
  event("response.completed", { response: { id: "r", status: "completed", output } });

const sse = (body: string) => new Response(body, { headers: { "content-type": "text/event-stream" } });

test("a message goes to the confirmed address with the confirmed key and nothing else that looks like one", async () => {
  let received: { headers: Headers; body: Record<string, unknown> } | undefined;
  await using cpa = serve(async (_path, request) => {
    received = { headers: request.headers, body: (await request.json()) as Record<string, unknown> };
    return sse(started + finished);
  });
  connect(`${cpa.url}/team/v1`);
  const target = model(MODEL, {
    headers: { AUTHORIZATION: "Bearer model", "X-Api-Key": "model", "x-kept": "1" },
  });
  const { message } = await send(target, {
    headers: { Authorization: "Bearer call", "x-goog-api-key": "call", "cf-aig-authorization": "call" },
  });
  expect(message).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Half" }] });
  expect(cpa.requests).toEqual([{ path: "/team/v1/v1/responses", key: `Bearer ${KEY}` }]);
  expect(received?.body.model).toBe(MODEL);
  const names = [...(received?.headers.keys() ?? [])];
  expect(names).toContain("x-kept");
  for (const name of ["x-api-key", "x-goog-api-key", "cf-aig-authorization"])
    expect(names).not.toContain(name);
  // OMP's own model object stays as it is.
  expect(target.baseUrl).toBe(PLACEHOLDER_BASE_URL);
  expect(target.headers).toHaveProperty("AUTHORIZATION");
  expect(session.notices).toEqual([]);
});

test("a WebSocket is never opened, even if OMP allows it and both the user and the model ask for it", async () => {
  const methods: string[] = [];
  await using cpa = serve((_path, request) => {
    methods.push(request.method);
    return sse(started + finished);
  });
  connect(cpa.url);
  setRuntimeProviderRule(PROVIDER_ID, { "supports-websockets": true });
  const wanted = { preferWebsockets: true };
  const { message } = await send(model(MODEL, wanted), wanted);
  expect(message?.stopReason).toBe("stop");
  expect(methods).toEqual(["POST"]);
});

const parameters = { type: "object", properties: { input: { type: "string" } }, required: ["input"] };
const WITH_TOOLS = {
  ...MESSAGE,
  tools: [
    {
      ...{ name: "change", description: "", parameters },
      customFormat: { syntax: "lark", definition: "start: /.+/" },
    },
    { name: "look", description: "", parameters },
  ],
} as Context;

// What OMP knows about the model must not matter, because it can be older than the model list.
test.each([
  ["native", true, undefined],
  ["native", true, "function"],
  ["a function", false, undefined],
  ["a function", false, "freeform"],
] as const)(
  "a tool with a grammar is %s if the model list says %p and OMP says %p",
  async (_format, grammarTools, applyPatchToolType) => {
    const bodies: Record<string, unknown>[] = [];
    await using cpa = serve(async (_path, request) => {
      bodies.push((await request.json()) as Record<string, unknown>);
      return sse(started + finished);
    });
    connect(cpa.url, { [MODEL]: { ...ROW, grammarTools } });
    const target = Object.freeze({ ...model(), applyPatchToolType }) as Model<Api>;
    const { message } = await send(target, {}, undefined, WITH_TOOLS);
    expect(message?.stopReason).toBe("stop");
    expect(bodies).toMatchObject([
      {
        tools: [
          grammarTools
            ? { type: "custom", name: "change", format: { type: "grammar", syntax: "lark" } }
            : { type: "function", name: "change", parameters: { required: ["input"] } },
          { type: "function", name: "look" },
        ],
      },
    ]);
  },
);

test("for merged models, the one picked by the level is checked and sent, and off adds no field", async () => {
  const bodies: { model: unknown; reasoning?: unknown }[] = [];
  const sent = () => bodies.map(({ model }) => model);
  await using cpa = serve(async (_path, request) => {
    bodies.push((await request.json()) as { model: unknown });
    return sse(started + finished);
  });
  const thinking = {
    mode: "effort",
    efforts: ["low", "high"],
    effortRouting: { off: "pair", low: "pair-thinking", high: "pair-thinking" },
  };
  const pair = Object.freeze(model("pair", { thinking }));
  Object.freeze(pair.compat);
  connect(cpa.url, { pair: ROW, "pair-thinking": ROW });
  await send(pair, { reasoning: "high" as never });
  await send(pair, { reasoning: "high" as never, disableReasoning: true });
  await send(pair, { disableReasoning: true });
  await send(pair);
  expect(sent()).toEqual(["pair-thinking", "pair", "pair", "pair"]);
  const efforts = [
    { reasoning: { effort: "high" } },
    ...bodies.slice(1).map(() => ({ reasoning: undefined })),
  ];
  expect(bodies.map(({ reasoning }) => ({ reasoning }))).toMatchObject(efforts);

  // OMP forces reasoning off for models that think through a tool. That is its choice, not a setting of ours.
  await send(pair, { forceReasoningOff: true });
  expect(bodies.at(-1)).toMatchObject({ model: "pair", reasoning: { effort: "none" } });

  connect(cpa.url, { pair: ROW });
  const { error } = await send(pair, { reasoning: "high" as never });
  expect(error?.message).toContain("does not contain this model");
  expect(bodies).toHaveLength(5);
});

test("off is sent as none, unless the model has no levels", async () => {
  const reasoning: unknown[] = [];
  await using cpa = serve(async (_path, request) => {
    reasoning.push(((await request.json()) as { reasoning?: unknown }).reasoning);
    return sse(started + finished);
  });
  connect(cpa.url);
  await send(model(), { disableReasoning: true });
  await send(model(MODEL, modelRow(MODEL, {}, responses)), { disableReasoning: true });
  expect(reasoning).toEqual([{ effort: "none" }, undefined]);
});

test("after CLIProxyAPI rejected the key, the user is sent to the key and not to another refresh", async () => {
  await using cpa = serve(() => Response.json({ error: "Invalid API key" }, { status: 401 }));
  connect(cpa.url);
  await expect(discoverModels(KEY)).rejects.toThrow("rejected this API key");
  const { error } = await send(model(MODEL));
  expect(error?.message).toContain("Run /cpa key");
  expect(error?.message).not.toContain("/cpa refresh");
  expect(cpa.requests).toHaveLength(1);
});

const REFRESH = "Run /cpa refresh";
test.each<[string, (root: string) => void, string[], Model<Api>?]>([
  [
    "a key that was not confirmed",
    (root) => connect(root, undefined, OTHER_KEY),
    ["not confirmed", "/login or /cpa key"],
  ],
  [
    "an edited address",
    (root) => {
      connect(root);
      profile.write(CONFIG, { ...profile.json(CONFIG), baseUrl: `${root}/other` });
    },
    ["not confirmed", "/login or /cpa key"],
  ],
  [
    "a missing model list",
    (root) => {
      connect(root);
      profile.write(SNAPSHOT, "{");
    },
    ["no CLIProxyAPI model list", REFRESH],
  ],
  [
    "a model list of another connection",
    (root) => {
      connect(root);
      profile.write(SNAPSHOT, { ...profile.json(SNAPSHOT), digest: "other" });
    },
    ["no CLIProxyAPI model list", REFRESH],
  ],
  [
    "a model that is not listed",
    (root) => connect(root, { "team/Coder": ROW }),
    ["does not contain this model", REFRESH, "/model"],
  ],
  [
    "a model named like a property of every object",
    (root) => connect(root),
    ["does not contain this model"],
    model("constructor"),
  ],
  [
    "a model with another protocol in the list",
    (root) => connect(root, { [MODEL]: { ...ROW, api: "openai-completions" } }),
    ["another protocol", REFRESH, "/model", "modelOverrides"],
  ],
  [
    "a protocol changed in OMP",
    (root) => connect(root),
    ["another protocol", "modelOverrides"],
    model(MODEL, { api: "openai-completions" }),
  ],
  [
    "a protocol that this version cannot send",
    (root) => connect(root, { [MODEL]: { ...ROW, api: "openai-codex-responses" } }),
    ["another protocol"],
    model(MODEL, { api: "openai-codex-responses" }),
  ],
])(
  "%s stops the message without a request, with an error and a notice",
  async (_case, prepare, expected, ...[target]) => {
    await using cpa = serve(() => sse(started + finished));
    prepare(cpa.url);
    const { error, message, resolved } = await send(target);
    expect(message).toBeUndefined();
    for (const part of expected) expect(error?.message).toContain(part);
    expect(session.notices).toEqual([error?.message ?? ""]);
    expect(cpa.requests).toEqual([]);
    // OMP asked for a key once, so it did not look for another one, and its session would not repeat either.
    expect(resolved).toBe(1);
    expect(retriable(classifyMessage({ errorMessage: error?.message }))).toBe(false);
  },
);

test("damaged settings stop the message, and only the notice says where the file is", async () => {
  await using cpa = serve(() => sse(started + finished));
  connect(cpa.url);
  profile.write(CONFIG, "{");
  const { error, resolved } = await send();
  expect(error?.message).toContain("settings file is damaged");
  expect(error?.message).not.toContain(profile.path(""));
  expect(session.notices).toEqual([expect.stringContaining(profile.path(CONFIG))]);
  expect([cpa.requests, resolved]).toEqual([[], 1]);
});

test("a change of the connection right before the request stops it, and the reason survives the adapter", async () => {
  await using old = serve(() => sse(started + finished));
  await using current = serve(() => sse(started + finished));
  connect(old.url);
  const { message, resolved } = await send(model(), { onPayload: () => connect(current.url) });
  expect(message).toMatchObject({
    stopReason: "error",
    errorMessage: "The CLIProxyAPI connection changed during this request, so nothing more was sent.",
  });
  expect(session.notices).toEqual([message?.errorMessage ?? ""]);
  expect([old.requests, current.requests, resolved]).toEqual([[], [], 1]);
  expect(retriable(classifyMessage(message as never))).toBe(false);
});

const upstream = { error: { message: "Reason from upstream", type: "x", code: "y" } };

// OMP's session decides what comes next, so it must get exactly what its adapter makes of the answer.
test.each<[number, unknown, string, "key"?]>([
  [401, { error: "Invalid API key" }, "401", "key"],
  [401, { error: "Missing API key" }, "401", "key"],
  [401, upstream, "Reason from upstream"],
  [403, upstream, "Reason from upstream"],
  [408, upstream, "Reason from upstream"],
  [429, upstream, "Reason from upstream"],
  [500, upstream, "Reason from upstream"],
  [503, upstream, "Reason from upstream"],
  [529, upstream, "Reason from upstream"],
  // CLIProxyAPI can be set to report a cooling account with any status from 400 to 599.
  [418, upstream, "Reason from upstream"],
  [599, upstream, "Reason from upstream"],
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
  if (status === 429 || status === 503) expect(message?.errorMessage).toContain("retry-after-ms=7000");
  expect(session.notices).toEqual(
    row[3] === "key" ? ["CLIProxyAPI rejected the API key. Run /cpa key to enter another one."] : [],
  );

  // The same answer without the extension. Its fetch does not follow the redirect either.
  expect(message).toMatchObject(await withoutExtension(cpa.url));
});

/** What OMP's adapter alone makes of the answer of a server. */
async function withoutExtension(root: string) {
  const { errorMessage, errorStatus, errorId } = await streamOpenAIResponses(
    { ...(model() as Model<"openai-responses">), baseUrl: `${root}/v1` },
    MESSAGE,
    {
      apiKey: KEY,
      maxHttpAttempts: 1,
      acceptEmptyResponse: true,
      fetch: (input, init) => fetch(input, { ...init, redirect: "manual" }),
    },
  ).result();
  return { errorMessage, errorStatus, errorId };
}

/** The first bytes of an answer that breaks off. */
async function truncated(status: number, body: string) {
  let requests = 0;
  let cuts = 0;
  const server = createServer((request, response) => {
    requests += 1;
    request.resume();
    response.writeHead(status, {
      ...{ "content-type": "application/json", "content-length": "1000", "retry-after": "18" },
    });
    response.write(body, () => {
      cuts += 1;
      cutAfterFlush(response);
    });
  });
  const { port, [Symbol.asyncDispose]: dispose } = await listen(server);
  return {
    url: `http://127.0.0.1:${port}`,
    counts: () => ({ requests, cuts }),
    [Symbol.asyncDispose]: dispose,
  };
}

test.each([401, 403, 408, 429, 500, 503])(
  "HTTP %i reaches OMP once and with its status even if the body breaks off",
  async (status) => {
    await using cpa = await truncated(status, '{"err');
    connect(cpa.url);
    const { message } = await send();
    expect(cpa.counts()).toEqual({ requests: 1, cuts: 1 });
    expect(message).toMatchObject({ stopReason: "error", errorStatus: status });
    if (status === 429 || status === 503) expect(message?.errorMessage).toContain("retry-after-ms=18000");
    const direct = await withoutExtension(cpa.url);
    expect(message).toMatchObject(direct);
    expect(session.notices).toEqual([]);
  },
);

test("an unfinished error body holds back neither the answer nor a reader that gives up", async () => {
  const cancelled = Promise.withResolvers<void>();
  const body = new ReadableStream({
    start: (controller) => controller.enqueue(new TextEncoder().encode('{"error":"Invalid')),
    cancel: () => cancelled.resolve(),
  });
  const headers = { "retry-after": "18", "x-kept": "1" };
  const original = new Response(body, { status: 401, statusText: "Some words", headers });
  const response = await observedFetch(async () => original)("http://host/");
  expect(response).toMatchObject({ status: 401, statusText: "Some words", ok: false });
  expect(Object.fromEntries(response.headers)).toEqual(headers);
  const reader = response.body?.getReader();
  expect(new TextDecoder().decode((await reader?.read())?.value)).toBe('{"error":"Invalid');
  await reader?.cancel();
  await cancelled.promise;
  expect(session.notices).toEqual([]);
});

test("a rejected key is recognized in an answer that arrives in pieces", async () => {
  const answer = new TextEncoder().encode(JSON.stringify({ error: "Invalid API key" }));
  const body = new ReadableStream({
    async start(controller) {
      for (const byte of answer) {
        controller.enqueue(Uint8Array.of(byte));
        await Bun.sleep(0);
      }
      controller.close();
    },
  });
  const response = await observedFetch(async () => new Response(body, { status: 401 }))("http://host/");
  expect(await response.json()).toEqual({ error: "Invalid API key" });
  expect(session.notices).toEqual([expect.stringContaining("rejected the API key")]);
});

test("an address of the answer stays known", async () => {
  await using cpa = serve(() => new Response("", { status: 503 }));
  const response = await observedFetch((input, init) => fetch(input, init))(`${cpa.url}/path`);
  expect([response.status, response.url]).toEqual([503, `${cpa.url}/path`]);
});

/** A server that sends `parts` of a reply and then neither ends nor continues it. */
async function unfinished(...parts: string[]) {
  const arrived = Promise.withResolvers<ServerResponse>();
  let requests = 0;
  const server = createServer((request, response) => {
    requests += 1;
    request.resume();
    if (parts.length > 0) response.writeHead(200, { "content-type": "text/event-stream" });
    for (const part of parts) response.write(part);
    arrived.resolve(response);
  });
  const { port, [Symbol.asyncDispose]: dispose } = await listen(server);
  return {
    url: `http://127.0.0.1:${port}`,
    arrived: arrived.promise,
    requests: () => requests,
    [Symbol.asyncDispose]: dispose,
  };
}

/** Resolves once OMP has passed on some text. */
async function firstText(events: AsyncIterable<AssistantMessageEvent>) {
  for await (const event of events) if (event.type === "text_delta") return event.delta;
}

test("cancelling before the reply or after some text stays a cancellation and sends nothing again", async () => {
  for (const parts of [[], [started]]) {
    await using cpa = await unfinished(...parts);
    connect(cpa.url);
    const cancel = new AbortController();
    const { message, resolved } = await send(model(), { signal: cancel.signal }, async (events) => {
      await cpa.arrived;
      if (parts.length > 0) expect(await firstText(events)).toBe("Half");
      cancel.abort();
    });
    expect(message?.stopReason).toBe("aborted");
    expect([cpa.requests(), resolved]).toEqual([1, 1]);
  }
  expect(session.notices).toEqual([]);
});

test("a reply that breaks off after some text is an error with the original reason, and is not requested again", async () => {
  await using cpa = await unfinished(started);
  connect(cpa.url);
  const { message, resolved } = await send(model(), {}, async (events) => {
    expect(await firstText(events)).toBe("Half");
    cutAfterFlush(await cpa.arrived);
  });
  expect(message).toMatchObject({
    stopReason: "error",
    errorMessage: expect.stringContaining("The socket connection was closed unexpectedly"),
  });
  expect([cpa.requests(), resolved]).toEqual([1, 1]);
  expect(session.notices).toEqual([]);
});
