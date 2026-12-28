import { afterEach, beforeEach, expect, test } from "bun:test";
import { classifyMessage, retriable } from "@oh-my-pi/pi-ai/error";
import { setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { streamGoogle } from "@oh-my-pi/pi-ai/providers/register-builtins";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { modelRow } from "../../src/catalog/models.ts";
import type { CatalogModel } from "../../src/catalog/request.ts";
import { PLACEHOLDER_BASE_URL, PROVIDER_ID } from "../../src/identity.ts";
import { createBinding } from "../../src/profile/binding.ts";
import { askFor, gemini } from "../../src/protocols/gemini.ts";
import { stream } from "../../src/provider/stream.ts";
import { limitsStatus } from "../../src/status/limits.ts";
import { CONFIG, KEY, SNAPSHOT, serve, useEmptyProfile, useSession } from "./support.ts";

// Gemini requests, sent through OMP's own dispatch and adapter to a server on loopback.

const MODEL = "team/gem";
const EFFORTS = { supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] };
const MESSAGE: Context = { messages: [{ role: "user", content: "Hello", timestamp: 0 }] };
const HIGH = { reasoning: "high" as never };
const pathOf = (id: string) => `/v1beta/models/${id}:streamGenerateContent?alt=sse`;

const profile = useEmptyProfile();
const session = useSession();
beforeEach(() => setProviderHooks(PROVIDER_ID, { stream }));
afterEach(() => setProviderHooks(PROVIDER_ID, undefined));

function connect(root: string, ids = [MODEL]) {
  const binding = createBinding(root, KEY);
  const row = { api: "google-generative-ai", websockets: false, grammarTools: false };
  const rows = Object.fromEntries(ids.map((id) => [id, row]));
  profile.write(CONFIG, { baseUrl: root, routeByModelFamily: true, binding });
  profile.write(SNAPSHOT, { digest: binding.digest, mode: "family", fetchedAt: "2026-01-01", rows });
}

/** `changes` stands for what OMP or the user's `modelOverrides` put on top of the row. */
function model(id = MODEL, changes: object = {}, announced: CatalogModel = EFFORTS) {
  const row = modelRow(id, announced, gemini);
  return buildModel({
    ...{ ...row, provider: PROVIDER_ID, baseUrl: PLACEHOLDER_BASE_URL, ...changes },
  } as never) as Model<"google-generative-ai">;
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

const event = (parts: object[], more: object = {}) =>
  `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts }, ...more }] })}\n\n`;
const HALF = event([{ text: "Half" }]);
const DONE = event([{ text: "" }], { finishReason: "STOP" });

/** One entry for each chunk of the connection, so that a test decides where the text is split. */
function sse(...chunks: string[]) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    async pull(controller) {
      const chunk = chunks.shift();
      if (chunk === undefined) return controller.close();
      controller.enqueue(encoder.encode(chunk));
      await Bun.sleep(2);
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

interface Body {
  contents: { role: string; parts: Record<string, unknown>[] }[];
  generationConfig?: { maxOutputTokens?: number; thinkingConfig?: object };
  [field: string]: unknown;
}

/** A stand-in for CLIProxyAPI that keeps the bodies of its requests. */
function serveGemini(reply = () => sse(HALF, DONE)) {
  const bodies: Body[] = [];
  const headers: Headers[] = [];
  const server = serve(async (_path, request) => {
    headers.push(request.headers);
    bodies.push((await request.json()) as Body);
    return reply();
  });
  return Object.assign(server, { bodies, headers, paths: () => server.requests.map(({ path }) => path) });
}

test("a message goes to the confirmed address with the confirmed key and the slashes of the model ID", async () => {
  await using cpa = serveGemini();
  connect(`${cpa.url}/team/v1`);
  const target = model(MODEL, { headers: { AUTHORIZATION: "Bearer model", "x-kept": "1" } });
  const { message } = await send(target, {
    ...HIGH,
    headers: { "X-Api-Key": "call", "X-Goog-Api-Key": "call", "cf-aig-authorization": "call" },
  });
  expect(message).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Half" }] });
  expect(cpa.paths()).toEqual(["/team/v1/v1beta/models/team/gem:streamGenerateContent?alt=sse"]);
  expect(cpa.bodies).toMatchObject([
    { generationConfig: { thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" } } },
  ]);
  const [headers] = cpa.headers;
  expect(headers?.get("x-goog-api-key")).toBe(KEY);
  expect(headers?.get("x-kept")).toBe("1");
  for (const name of ["authorization", "x-api-key", "cf-aig-authorization"])
    expect(headers?.has(name)).toBe(false);
  expect(session.notices).toEqual([]);
});

// Every one of these would ask another path than the one with this ID, or is not safe behind every proxy.
test.each([
  "a?b",
  "a#b",
  "a%2fb",
  "a%252fb",
  "100%",
  "a\\b",
  "a\tb",
  "../a",
  "a/../b",
  "a/./b",
  "a/..",
  ".",
  "..",
])("a model with the ID %j is refused without a request", async (id) => {
  await using cpa = serveGemini();
  connect(cpa.url, [id]);
  const { message, error, resolved } = await send(model(id));
  expect(message).toBeUndefined();
  expect(error?.message).toContain("another alias in CLIProxyAPI");
  expect(session.notices).toEqual([error?.message ?? ""]);
  expect([cpa.requests, resolved]).toEqual([[], 1]);
  expect(retriable(classifyMessage({ errorMessage: error?.message }))).toBe(false);
});

test.each(["gemini-3-pro", "a/b/c", "a:b", "a..b", ".a", "a.", "a b", "ä/日本", "a+b&c=d", "a//b", "a[1m]"])(
  "a model with the ID %j is asked under exactly this name",
  async (id) => {
    await using cpa = serveGemini();
    connect(cpa.url, [id]);
    expect((await send(model(id))).message?.stopReason).toBe("stop");
    expect(cpa.paths().map(decodeURIComponent)).toEqual([pathOf(id)]);
  },
);

test("an unknown output limit is left out, every other one is sent and shown as sent", async () => {
  await using cpa = serveGemini();
  connect(cpa.url);
  const output = async (target: Model<"google-generative-ai">) =>
    (await limitsStatus({ model: target } as never)).find((line) => line.startsWith("Output limit"));
  const NOT_SENT = "Output limit: 16,384 tokens, only for OMP itself. Requests name no limit";
  const known = { ...EFFORTS, max_tokens: 16_384 };
  for (const [target, options, sent, shown] of [
    [model(), {}, undefined, NOT_SENT],
    [model(), HIGH, undefined, NOT_SENT],
    [model(MODEL, {}, known), HIGH, 16_384, "Output limit: 16,384 tokens"],
    // The user raises the limit. The other field is only needed for the stand-in itself.
    [model(MODEL, { maxTokens: 100_000 }), HIGH, 100_000, "Output limit: 100,000 tokens"],
    [model(MODEL, { omitMaxOutputTokens: false }), HIGH, 16_384, "Output limit: 16,384 tokens"],
  ] as const) {
    cpa.bodies.length = 0;
    await send(target, options);
    expect(cpa.bodies.map(({ generationConfig }) => generationConfig?.maxOutputTokens)).toEqual([sent]);
    expect(await output(target)).toBe(shown);
  }
  // OMP itself asks for less, for example for a title.
  cpa.bodies.length = 0;
  await send(model(), { maxTokens: 50 });
  expect(cpa.bodies).toMatchObject([{ generationConfig: { maxOutputTokens: 50 } }]);
});

test("off is sent as the lowest level, unless the model has no levels", async () => {
  await using cpa = serveGemini();
  connect(cpa.url);
  await send(model(), { ...HIGH, disableReasoning: true });
  await send(model(MODEL, {}, {}), { disableReasoning: true });
  expect(cpa.bodies.map(({ generationConfig }) => generationConfig)).toEqual([
    { thinkingConfig: { includeThoughts: false, thinkingLevel: "MINIMAL" } },
    undefined,
  ]);
});

test("for merged models, the one picked by the level is checked and sent, and off adds no field", async () => {
  await using cpa = serveGemini();
  const thinking = {
    ...{ mode: "google-level", efforts: ["low", "high"], suppressWhenOff: true },
    effortRouting: { off: "pair", low: "pair-thinking", high: "pair-thinking" },
  };
  const pair = Object.freeze(model("pair", { thinking }));
  connect(cpa.url, ["pair", "pair-thinking"]);
  // A reply under another name would not count as one of the current model.
  expect((await send(pair, HIGH)).message?.model).toBe("pair");
  await send(pair, { ...HIGH, disableReasoning: true });
  await send(pair, { ...HIGH, forceReasoningOff: true });
  await send(pair);
  const sent = ["pair-thinking", "pair", "pair", "pair"].map(pathOf);
  expect(cpa.paths()).toEqual(sent);
  const [high, ...off] = cpa.bodies.map(({ generationConfig }) => generationConfig?.thinkingConfig);
  expect(high).toMatchObject({ thinkingLevel: "HIGH" });
  expect(off).toEqual([undefined, undefined, undefined]);

  connect(cpa.url, ["pair"]);
  const { error } = await send(pair, HIGH);
  expect(error?.message).toContain("does not contain this model");
  expect(cpa.paths()).toEqual(sent);
});

test("every request of a reply asks the chosen model of a pair, and no other address is ever changed", async () => {
  const replies = [
    [event([{ text: "One" }], { finishReason: "CONTINUATION", continuationToken: "token-1" })],
    [event([{ text: ", two" }]), DONE],
  ];
  await using cpa = serveGemini(() => sse(...(replies.shift() ?? [])));
  connect(cpa.url, ["pair-thinking"]);
  const effortRouting = { off: "pair", low: "pair-thinking", high: "pair-thinking" };
  const thinking = { mode: "google-level", efforts: ["low", "high"], effortRouting };
  expect((await send(model("pair", { thinking }), HIGH)).message).toMatchObject({
    ...{ stopReason: "stop", model: "pair", content: [{ text: "One, two" }] },
  });
  expect(cpa.paths()).toEqual([pathOf("pair-thinking"), pathOf("pair-thinking")]);

  const baseUrl = `${cpa.url}/v1beta`;
  const ask = askFor("other", { ...model("pair"), baseUrl }, fetch);
  for (const address of [
    `${baseUrl}/models/pair:generateContent`,
    `${baseUrl}/models/pair:streamGenerateContent?alt=sse&more=1`,
    `${baseUrl}/models/pairs:streamGenerateContent?alt=sse`,
    `${cpa.url}/v1/models/pair:streamGenerateContent?alt=sse`,
  ]) {
    session.notices.length = 0;
    await expect(ask(address)).rejects.toThrow("so nothing was sent");
    expect(session.notices).toHaveLength(1);
  }
  expect(cpa.requests).toHaveLength(2);
});

test("tools, their calls and their results are sent in the form of Gemini", async () => {
  await using cpa = serveGemini();
  connect(cpa.url);
  const parameters = { type: "object", properties: { path: { type: "string" } }, required: ["path"] };
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
  const call = { type: "toolCall", id: "call-1", name: "look", arguments: { path: "a" } };
  const context = {
    systemPrompt: ["Be brief"],
    tools: [{ name: "look", description: "Looks", parameters }],
    messages: [
      ...MESSAGE.messages,
      {
        ...{ role: "assistant", content: [call], stopReason: "toolUse", timestamp: 1 },
        ...{ api: "google-generative-ai", provider: PROVIDER_ID, model: MODEL, usage },
      },
      {
        ...{ role: "toolResult", toolCallId: "call-1", toolName: "look", isError: false, timestamp: 2 },
        content: [{ type: "text", text: "found" }],
      },
    ],
  } as unknown as Context;
  expect((await send(model(), HIGH, context)).message?.stopReason).toBe("stop");
  expect(cpa.bodies).toMatchObject([
    {
      systemInstruction: { parts: [{ text: "Be brief" }] },
      tools: [{ functionDeclarations: [{ name: "look", description: "Looks" }] }],
      contents: [
        { role: "user", parts: [{ text: "Hello" }] },
        { role: "model", parts: [{ functionCall: { name: "look", args: { path: "a" } } }] },
        { role: "user", parts: [{ functionResponse: { name: "look", response: { output: "found" } } }] },
      ],
    },
  ]);
});

test("a reply that the server continues is asked for with its token and stays one message", async () => {
  const replies = [
    [HALF, event([{ text: "" }], { finishReason: "CONTINUATION", continuationToken: "token-1" })],
    [event([{ text: " and half" }]), DONE],
  ];
  await using cpa = serveGemini(() => sse(...(replies.shift() ?? [])));
  connect(cpa.url);
  const { message } = await send();
  expect(message).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Half and half" }] });
  expect(cpa.paths()).toEqual([pathOf(MODEL), pathOf(MODEL)]);
  expect(cpa.bodies[1]).toEqual({ ...cpa.bodies[0], continuationToken: "token-1" } as Body);
});

// Copied from what CLIProxyAPI 8.1.38 wrote after its upstream had answered with this status.
const BARE = {
  429: `{"error":{"code":429,"message":"Reason \\u003cof\\u003e \\"upstream\\"\\nsecond line","status":"RESOURCE_EXHAUSTED","details":[{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"7s"}]}}\n\n`,
  500: `{"error":{"code":500,"message":"unexpected EOF","status":"INTERNAL"}}\n\n`,
  503: `{"error":{"code":503,"message":"busy","status":"UNAVAILABLE"}}\n\n`,
};
const KEEP_ALIVE = "\n\n";

test.each([
  ["at the start", []],
  ["after a keep-alive", [KEEP_ALIVE]],
  ["after a part of the reply", [HALF]],
  ["after a part of the reply and a keep-alive", [HALF, KEEP_ALIVE]],
])(
  "an error that CLIProxyAPI writes into a reply %s reaches OMP once and complete",
  async (_name, before) => {
    for (const [status, reason] of [
      [429, 'Reason <of> "upstream"\nsecond line (RESOURCE_EXHAUSTED)'],
      [500, "unexpected EOF (INTERNAL)"],
      [503, "busy (UNAVAILABLE)"],
    ] as const) {
      const complete = [...before, BARE[status]].join("");
      const splits = [[...before, BARE[status]], [complete], [...complete]];
      for (const chunks of splits) {
        await using cpa = serveGemini(() => sse(...chunks));
        connect(cpa.url);
        const { message } = await send();
        expect(cpa.requests).toHaveLength(1);
        expect(message).toMatchObject({ stopReason: "error", errorStatus: status });
        expect(message?.errorMessage).toContain(reason);
        const text = message?.content.map((part) => (part.type === "text" ? part.text : "")).join("");
        expect(text).toBe(before.includes(HALF) ? "Half" : "");
      }
    }
    expect(session.notices).toEqual([]);
  },
);

test("without the extension such an error looks like a lost connection", async () => {
  await using cpa = serveGemini(() => sse(HALF, BARE[503]));
  const direct = { ...model(), baseUrl: `${cpa.url}/v1beta` };
  const options = { apiKey: KEY, maxHttpAttempts: 1, acceptEmptyResponse: true };
  const { errorMessage } = await streamGoogle(direct, MESSAGE, options).result();
  expect(errorMessage).toContain("ended without a finish reason");
});

test("a reply that only talks about such an error stays as it is, however it is split", async () => {
  const text = `\n\n${BARE[503]}data: ${BARE[429]}\n\n{"error":`;
  const complete = event([{ text }]) + DONE;
  for (const chunks of [[complete], [...complete], complete.split(/(?=\{"error|\\n)/)]) {
    await using cpa = serveGemini(() => sse(...chunks));
    connect(cpa.url);
    const { message } = await send();
    expect(message).toMatchObject({ stopReason: "stop", content: [{ type: "text", text }] });
  }
});

test("text arrives while the rest of the reply is still open", async () => {
  const more = Promise.withResolvers<void>();
  const encoder = new TextEncoder();
  await using cpa = serve(() => {
    const body = new ReadableStream({
      async start(controller) {
        // The end of the first event has not arrived yet, but that must not hold the text of an earlier one.
        controller.enqueue(encoder.encode(HALF));
        await more.promise;
        controller.enqueue(encoder.encode(DONE));
        controller.close();
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  connect(cpa.url);
  const events = streamSimple(model(), MESSAGE, { apiKey: KEY });
  for await (const { type } of events) if (type === "text_delta") more.resolve();
  expect(await events.result()).toMatchObject({ stopReason: "stop", content: [{ text: "Half" }] });
});

const upstream = { error: { code: 1, message: "Reason from upstream", status: "X" } };

test.each<[number, unknown, string, "key"?]>([
  [401, { error: "Invalid API key" }, "401", "key"],
  [401, upstream, "Reason from upstream"],
  [403, upstream, "Reason from upstream"],
  [429, upstream, "Reason from upstream"],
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
  const { errorMessage, errorStatus, errorId } = await streamGoogle(
    { ...model(), baseUrl: `${cpa.url}/v1beta` },
    MESSAGE,
    {
      ...{ apiKey: KEY, maxHttpAttempts: 1, acceptEmptyResponse: true },
      fetch: (input, init) => fetch(input, { ...init, redirect: "manual" }),
    },
  ).result();
  expect(message).toMatchObject({ errorMessage, errorStatus, errorId });
});
