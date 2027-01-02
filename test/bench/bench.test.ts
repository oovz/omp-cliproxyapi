import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { selfSigned } from "./certificate.ts";
import { deltaText, json, readStream, send } from "./client.ts";
import { listen } from "./http.ts";
import { type Bench, DEFAULT_CHANNELS, startBench } from "./index.ts";
import { ENHANCED_CATALOG, type MessageCut, OWNERSHIP_CATALOG, startProxy } from "./proxy.ts";
import { Recorder } from "./record.ts";
import { REASONING_STATE } from "./upstream.ts";

const CODEX = "acme/coder";
const CHAT = "acme/writer";
const CLAUDE = "acme/thinker";
const GEMINI = "acme/gem";
const PROMPT = "prompt-marker-4711";
const INSTRUCTIONS = "instruction-marker-4712";

let bench: Bench;
beforeAll(async () => {
  bench = await startBench({
    channels: [
      ...DEFAULT_CHANNELS,
      { kind: "claude", models: [{ name: "claude-test", alias: CLAUDE }] },
      { kind: "gemini", models: [{ name: "gemini-test", alias: GEMINI }] },
    ],
    probe: ({ body }) => ({ prompts: JSON.stringify(body).split(PROMPT).length - 1 }),
  });
}, 120_000);
afterAll(() => bench?.[Symbol.asyncDispose]());
beforeEach(() => bench.reset());

const ask = (model: string, init?: RequestInit, port = "main") =>
  send(
    bench.proxy.url(port),
    "/v1/responses",
    bench.keys.primary,
    { model, stream: true, instructions: INSTRUCTIONS, input: [{ role: "user", content: PROMPT }] },
    init,
  );
/** Open a WebSocket for inference. */
const openSocket = (port = "main") =>
  new WebSocket(`${bench.proxy.url(port).replace("http", "ws")}/v1/responses`, {
    headers: { authorization: `Bearer ${bench.keys.primary}` },
  });
/** Whether the handshake succeeds. */
function opens(socket: WebSocket): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  socket.onopen = () => resolve(true);
  socket.onclose = () => resolve(false);
  return promise;
}
/** Ask over an open WebSocket and wait for the whole reply. */
function askOver(socket: WebSocket, text = PROMPT, previous?: string) {
  const { promise, resolve, reject } = Promise.withResolvers<{ type: string }[]>();
  const events: { type: string }[] = [];
  socket.onmessage = ({ data }) => {
    const event: { type: string } = JSON.parse(String(data));
    events.push(event);
    if (event.type === "response.completed") resolve(events);
  };
  socket.onclose = () => reject(new Error(`WebSocket closed after ${events.at(-1)?.type}`));
  const input = [{ type: "message", role: "user", content: [{ type: "input_text", text }] }];
  const request = { type: "response.create", model: CODEX, reasoning: { effort: "low" }, input };
  socket.send(JSON.stringify({ ...request, previous_response_id: previous }));
  return promise;
}
const only = <T>(items: T[]): T => {
  expect(items).toHaveLength(1);
  return items[0] as T;
};
/** Whether a promise is still pending after a moment. */
const pending = (promise: Promise<unknown>) =>
  Promise.race([promise.then(() => false), Bun.sleep(150).then(() => true)]);

describe("normal operation", () => {
  test.each([
    [CODEX, "codex", "gpt-6.1-sol"],
    [CHAT, "chat", "kimi-k2"],
    [CLAUDE, "claude", "claude-test"],
    [GEMINI, "gemini", "gemini-test"],
  ] as const)("%s answers a direct request to CLIProxyAPI", async (model, kind, upstreamModel) => {
    bench.upstreams[kind].enqueue({ text: "forty-two" });
    const reply = await readStream(
      await send(bench.cpa.url, "/v1/responses", bench.keys.primary, { model, stream: true, input: PROMPT }),
    );
    expect(reply.status).toBe(200);
    expect(reply.broken).toBe(false);
    expect(deltaText(reply.events)).toBe("forty-two");
    expect(reply.events.at(-1).type).toBe("response.completed");

    const received = only(bench.upstreams[kind].requests);
    expect(received.body?.model).toBe(upstreamModel);
    // The channel credential goes upstream, never the client key.
    expect(received.keys).toEqual({
      [kind === "gemini" ? "x-goog-api-key" : "authorization"]:
        `channel:${kind === "chat" ? "moonshot" : kind}`,
    });
    expect(received.outcome).toBe("complete");
    expect(bench.proxy.requests).toEqual([]);
  });

  test("Chat clients get streamed and whole replies", async () => {
    const body = { model: CHAT, messages: [{ role: "user", content: PROMPT }] };
    const url = bench.proxy.url("main");
    const streamed = await readStream(
      await send(url, "/v1/chat/completions", bench.keys.primary, { ...body, stream: true }),
    );
    expect(streamed.events.map((event) => event.choices[0]?.delta.content ?? "").join("")).toBe("OK");
    const whole = await json(send(url, "/v1/chat/completions", bench.keys.primary, body));
    expect(whole.choices[0].message.content).toBe("OK");
  });

  test.each([
    [CODEX, "codex"],
    [CHAT, "chat"],
    [CLAUDE, "claude"],
    [GEMINI, "gemini"],
  ] as const)("%s calls a function and receives its result", async (model, kind) => {
    bench.upstreams[kind].respond(({ record }) =>
      record.body?.turns.some((turn) => /output|result/.test(turn.kind))
        ? { text: "done" }
        : { tools: [{ name: "lookup", arguments: { city: "Oslo" } }] },
    );
    const tools = [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }];
    const input: unknown[] = [{ role: "user", content: PROMPT }];
    const request = () =>
      send(bench.proxy.url("main"), "/v1/responses", bench.keys.primary, {
        model,
        stream: true,
        tools,
        input,
      });

    const first = await readStream(await request());
    const call = first.events.find((event) => event.type === "response.output_item.done").item;
    expect(call).toMatchObject({ type: "function_call", name: "lookup" });
    expect(JSON.parse(call.arguments)).toEqual({ city: "Oslo" });

    input.push(
      { type: "function_call", call_id: call.call_id, name: call.name, arguments: call.arguments },
      { type: "function_call_output", call_id: call.call_id, output: "rain" },
    );
    expect(deltaText((await readStream(await request())).events)).toBe("done");

    // The records link the call and its result by label, on both sides of CLIProxyAPI.
    const client = bench.proxy.requests[1]?.body?.turns.flatMap((turn) => turn.call ?? []) ?? [];
    expect(client).toHaveLength(2);
    expect(new Set(client).size).toBe(1);
    const upstream = bench.upstreams[kind].requests[1]?.body?.turns.flatMap((turn) => turn.call ?? []) ?? [];
    expect(upstream).toHaveLength(2);
    expect(new Set(upstream).size).toBe(1);
  });

  test.each([
    [CODEX, "codex", "/responses", true],
    // Chat has no field for it.
    [CHAT, "chat", "/chat/completions", false],
    [CLAUDE, "claude", "/v1/messages", true],
    [GEMINI, "gemini", "/v1beta/models/any:streamGenerateContent?alt=sse", true],
  ] as const)("%s reasons before it answers", async (model, kind, path, hasState) => {
    const upstream = bench.upstreams[kind];
    const reply = {
      ...{ reasoning: "step by step", text: "done" },
      tools: [{ name: "lookup", arguments: { city: "Oslo" } }],
    };
    upstream.enqueue(reply, reply);
    const { events } = await readStream(await ask(model));
    const summary = events.filter(({ type }) => type === "response.reasoning_summary_text.delta");
    expect(summary.map(({ delta }) => delta).join("")).toBe("step by step");
    expect(deltaText(events)).toBe("done");
    expect(events.at(-1).response.output.at(-1).type).toBe("function_call");

    // What CLIProxyAPI makes of the state depends on the channel, so this asks the upstream itself.
    const direct = await readStream(await send(upstream.url, path, "any", { model: "any", stream: true }));
    expect(JSON.stringify(direct.events).includes(REASONING_STATE)).toBe(hasState);
  });

  test("a Codex channel passes a freeform tool call through", async () => {
    bench.upstreams.codex.enqueue({ tools: [{ name: "patch", input: "*** Begin" }] });
    const { events } = await readStream(
      await send(bench.proxy.url("main"), "/v1/responses", bench.keys.primary, {
        model: CODEX,
        stream: true,
        input: PROMPT,
        tools: [{ type: "custom", name: "patch" }],
      }),
    );
    expect(events.find((event) => event.type === "response.output_item.done").item).toMatchObject({
      type: "custom_tool_call",
      name: "patch",
      input: "*** Begin",
    });
  });

  test("a WebSocket conversation passes through to CLIProxyAPI, and its messages are counted", async () => {
    // The second message needs the longer length field of a frame, and arrives in several pieces.
    const long = PROMPT.repeat(20_000);
    bench.upstreams.codex.enqueue({ text: "over the socket" }, { text: long });
    const socket = openSocket("team");
    expect(await opens(socket)).toBe(true);
    expect(deltaText(await askOver(socket))).toBe("over the socket");
    expect(deltaText(await askOver(socket, long))).toBe(long);
    socket.close();
    const sent = { type: "response.create", body: { model: CODEX, effort: "low" } };
    expect(bench.proxy.requests[0]?.messages).toMatchObject({
      sent: [
        { ...sent, probe: { prompts: 1 } },
        { ...sent, probe: { prompts: 20_000 } },
      ],
      received: { "response.output_text.delta": 4, "response.completed": 2 },
    });
    expect(only(bench.proxy.requests)).toMatchObject({
      upgrade: true,
      path: "/team/v1/v1/responses",
      keys: { authorization: "primary" },
      client: { status: 101 },
      cpa: { path: "/v1/responses", status: 101 },
    });
  });
});

describe("breaking an open WebSocket", () => {
  /** Resolves with the types of all events that arrive before the connection ends. */
  function untilClosed(socket: WebSocket) {
    const { promise, resolve } = Promise.withResolvers<string[]>();
    const types: string[] = [];
    socket.onmessage = ({ data }) => types.push(JSON.parse(String(data)).type);
    socket.onclose = () => resolve(types);
    return promise;
  }
  const ending = async (cut: MessageCut) => {
    const injected = bench.proxy.inject({ upgrade: true, times: 1, cut });
    const socket = openSocket();
    expect(await opens(socket)).toBe(true);
    // Asking sets the handlers of a complete reply, so they are replaced afterwards.
    askOver(socket).catch(() => {});
    const types = await untilClosed(socket);
    return { injected, types, record: only(bench.proxy.requests) };
  };

  test("right after a chosen event, which still arrives, and nothing after it", async () => {
    bench.upstreams.codex.enqueue({ text: "abcdef" });
    const { injected, types, record } = await ending({ after: "response.output_text.delta" });
    expect(injected.fired).toBe(1);
    // The reply has two of them.
    expect(types.filter((type) => type === "response.output_text.delta")).toHaveLength(1);
    expect(types.at(-1)).toBe("response.output_text.delta");
    expect(record.client).toEqual({ status: 101, outcome: "cut" });
    expect(Object.values(record.messages?.received ?? {}).reduce((sum, count) => sum + count)).toBe(
      types.length,
    );
    expect(bench.proxy.injections).toMatchObject([
      { action: "cut", detail: "after response.output_text.delta", request: record.id },
    ]);
  });

  test("before any answer, once the upstream has the request", async () => {
    bench.upstreams.codex.enqueue({ stall: { after: "headers", until: new Promise(() => {}) } });
    const { requests } = bench.upstreams.codex;
    const until = (async () => {
      while (!requests[0]?.faults.length) await Bun.sleep(10);
    })();
    const { types, record } = await ending({ after: "response.create", until });
    expect(types).toEqual([]);
    expect(record.messages).toMatchObject({ sent: [{ type: "response.create" }], received: {} });
    expect(only(requests).faults).toEqual(["stall:headers"]);
  });

  test("in a later exchange of the same connection", async () => {
    bench.proxy.inject({ upgrade: true, cut: { after: "response.created", exchange: 2 } });
    const socket = openSocket();
    expect(await opens(socket)).toBe(true);
    expect((await askOver(socket)).at(-1)?.type).toBe("response.completed");
    await expect(askOver(socket)).rejects.toThrow("closed after response.created");
    const { messages, client } = only(bench.proxy.requests);
    expect(client.outcome).toBe("cut");
    expect(messages?.sent).toHaveLength(2);
    expect(messages?.received).toMatchObject({ "response.created": 2, "response.completed": 1 });
  });

  test("records link a continued conversation to the reply it continues", async () => {
    const socket = openSocket();
    expect(await opens(socket)).toBe(true);
    const response = ((await askOver(socket)).at(-1) as unknown as { response: { id: string } }).response;
    await askOver(socket, PROMPT, response.id);
    socket.close();
    const { messages } = only(bench.proxy.requests);
    const [first] = messages?.completed ?? [];
    expect(first).toMatch(/^response#\d+$/);
    expect(messages?.sent.map(({ body }) => body?.previousResponse)).toEqual([null, first as string]);
    expect(messages?.completed).toHaveLength(2);
  });
});

describe("web search", () => {
  const PAGE = { title: "A page", url: "https://page.example/" };
  const TEXT = "The page says so";
  // What OMP sends to search with each protocol. CLIProxyAPI passes on the page and the text that cites it.
  test.each([
    ["codex", CODEX, "/v1/responses", { input: PROMPT, tools: [{ type: "web_search" }] }, "web_search"],
    [
      "claude",
      CLAUDE,
      "/v1/messages",
      {
        ...{ max_tokens: 100, messages: [{ role: "user", content: PROMPT }] },
        tools: [{ type: "web_search_20250305", name: "web_search" }],
      },
      "web_search_20250305",
    ],
    [
      "gemini",
      GEMINI,
      `/v1beta/models/${GEMINI}:streamGenerateContent?alt=sse`,
      { contents: [{ role: "user", parts: [{ text: PROMPT }] }], tools: [{ googleSearch: {} }] },
      "googleSearch",
    ],
  ] as const)("%s: a reply can come from a search", async (kind, model, path, body, tool) => {
    bench.upstreams[kind].enqueue({ text: TEXT, search: PAGE });
    const { primary } = bench.keys;
    const response = await send(bench.proxy.url("main"), path, primary, { model, ...body });
    const answer = await response.text();
    for (const part of [PAGE.title, PAGE.url]) expect(answer).toContain(part);
    // Gemini streams the text in two parts.
    expect(answer).toContain(TEXT.slice(TEXT.length / 2));
    for (const { body } of [only(bench.proxy.requests), only(bench.upstreams[kind].requests)]) {
      expect(body?.tools.map(({ type }) => type)).toContain(tool);
    }
  });
});

describe("upstream faults", () => {
  test.each([
    [CODEX, "codex"],
    [CHAT, "chat"],
    [CLAUDE, "claude"],
    [GEMINI, "gemini"],
  ] as const)("%s: a status reaches the client after one upstream request", async (model, kind) => {
    for (const status of [429, 503, 403]) {
      bench.reset();
      bench.upstreams[kind].enqueue({ status, headers: { "retry-after": "7" } });
      const response = await ask(model);
      expect(response.status).toBe(status);
      await response.text();
      expect(only(bench.upstreams[kind].requests)).toMatchObject({ status, faults: [`status:${status}`] });
    }
    // The failures above must not make CLIProxyAPI rest the only credential.
    expect((await readStream(await ask(model))).events.at(-1).type).toBe("response.completed");
  });

  test.each([
    [CODEX, "codex"],
    [CHAT, "chat"],
    [CLAUDE, "claude"],
    [GEMINI, "gemini"],
  ] as const)("%s: the stream breaks at the chosen point", async (model, kind) => {
    const upstream = bench.upstreams[kind];
    const tools = [{ name: "lookup", arguments: { city: "Oslo" } }];
    const run = async (cut: "connection" | "headers" | "first-text" | "text" | "tools") => {
      bench.reset();
      upstream.enqueue({ text: "abcdef", tools, cut });
      const result = await readStream(await ask(model));
      const record = only(upstream.requests);
      expect(record.faults).toEqual([`cut:${cut}`]);
      expect(record.outcome).toBe("cut");
      const types = result.events.map((event) => event.type);
      expect(types).not.toContain("response.completed");
      return { ...result, text: deltaText(result.events), types };
    };
    expect((await run("connection")).status).toBeGreaterThanOrEqual(500);
    expect((await run("headers")).text).toBe("");
    expect((await run("first-text")).text).toBe("abc");
    const text = await run("text");
    expect(text.text).toBe("abcdef");
    expect(text.types).not.toContain("response.function_call_arguments.delta");
    const tool = await run("tools");
    expect(tool.text).toBe("abcdef");
    expect(tool.types).toContain("response.function_call_arguments.delta");
  });

  test.each([
    ["codex", "/responses"],
    ["chat", "/chat/completions"],
    ["claude", "/v1/messages"],
    ["gemini", "/v1beta/models/any:streamGenerateContent?alt=sse"],
  ] as const)("the %s upstream really drops the connection", async (kind, path) => {
    const { url } = bench.upstreams[kind];
    const body = { model: "any", stream: true };
    expect((await readStream(await send(url, path, "any", body))).broken).toBe(false);
    bench.upstreams[kind].enqueue({ cut: "first-text" }, { cut: "headers" }, { cut: "connection" });
    const midway = await readStream(await send(url, path, "any", body));
    expect(midway.broken).toBe(true);
    expect(midway.events.length).toBeGreaterThan(0);
    expect(await readStream(await send(url, path, "any", body))).toMatchObject({ broken: true, events: [] });
    await expect(send(url, path, "any", body)).rejects.toThrow();
  });

  test("a Gemini reply can end with an error inside the stream", async () => {
    const { url } = bench.upstreams.gemini;
    bench.upstreams.gemini.enqueue({ text: "abcdef", event: { after: "first-text", body: { error: "x" } } });
    const path = "/v1beta/models/any:streamGenerateContent?alt=sse";
    const { events, broken } = await readStream(await send(url, path, "any", {}));
    expect(events).toMatchObject([
      { candidates: [{ content: { parts: [{ text: "abc" }] } }] },
      { error: "x" },
    ]);
    expect([broken, only(bench.upstreams.gemini.requests).faults]).toEqual([false, ["event:first-text"]]);
  });

  test("a reply waits before its headers or in the middle", async () => {
    const start = Promise.withResolvers<void>();
    const middle = Promise.withResolvers<void>();
    bench.upstreams.codex.enqueue({
      text: "abcdef",
      delay: start.promise,
      stall: { after: "first-text", until: middle.promise },
    });
    const response = ask(CODEX);
    expect(await pending(response)).toBe(true);
    start.resolve();
    const reading = readStream(await response);
    expect(await pending(reading)).toBe(true);
    const record = only(bench.upstreams.codex.requests);
    expect(record.faults).toEqual(["delay", "stall:first-text"]);
    expect(record.outcome).toBe("pending");
    middle.resolve();
    expect(deltaText((await reading).events)).toBe("abcdef");
  });

  test("cancelling during a stall reaches the upstream", async () => {
    bench.upstreams.codex.enqueue({ stall: { after: "first-text", until: new Promise(() => {}) } });
    const abort = new AbortController();
    const response = await ask(CODEX, { signal: abort.signal });
    const reading = readStream(response);
    expect(await pending(reading)).toBe(true);
    abort.abort();
    expect((await reading).broken).toBe(true);
    await Bun.sleep(300);
    expect(only(bench.upstreams.codex.requests).outcome).toBe("caller-closed");
    expect(only(bench.proxy.requests).client.outcome).toBe("closed");
  });

  test("a script that cannot take effect is reported instead of passing silently", async () => {
    bench.upstreams.codex.enqueue({ text: "no tools here", cut: "tools" });
    expect((await ask(CODEX)).status).toBe(500);
    expect(only(bench.upstreams.codex.requests).faults[0]).toStartWith("bench-error:");
  });
});

describe("observing proxy", () => {
  const catalog = (port = "main") =>
    send(bench.proxy.url(port), "/v1/models?client_version=pi", bench.keys.primary);

  test("ports keep their own mount prefix and refuse other paths", async () => {
    expect(bench.proxy.url("team")).toEndWith("/team/v1");
    expect((await catalog("team")).status).toBe(200);
    const outside = await send(new URL(bench.proxy.url("team")).origin, "/v1/models", bench.keys.primary);
    expect(outside.status).toBe(404);
    expect(bench.proxy.requests).toMatchObject([
      {
        port: "team",
        mounted: true,
        path: "/team/v1/v1/models?client_version=pi",
        cpa: { path: "/v1/models?client_version=pi", status: 200 },
      },
      { port: "team", mounted: false, path: "/v1/models", client: { status: 404 }, cpa: null },
    ]);
  });

  test("a port can lead to the same CLIProxyAPI below its prefix, too", async () => {
    await using nested = await startBench({ ports: [{ name: "main", mount: "/team", nested: "/deep" }] });
    const { proxy, keys } = nested;
    const list = (root: string) => send(root, "/v1/models?client_version=pi", keys.primary);
    for (const root of [proxy.url("main"), `${proxy.url("main")}/deep`]) {
      expect((await list(root)).status).toBe(200);
    }
    expect(proxy.requests).toMatchObject([
      { path: "/team/v1/models?client_version=pi", cpa: { path: "/v1/models?client_version=pi" } },
      { path: "/team/deep/v1/models?client_version=pi", cpa: { path: "/v1/models?client_version=pi" } },
    ]);
  });

  test("CLIProxyAPI itself rejects unknown and missing keys", async () => {
    const url = bench.proxy.url("main");
    const rejected = await send(url, "/v1/models", bench.keys.rejected);
    expect([rejected.status, await rejected.json()]).toEqual([401, { error: "Invalid API key" }]);
    const missing = await fetch(`${url}/v1/models`);
    expect([missing.status, await missing.json()]).toEqual([401, { error: "Missing API key" }]);
    expect((await send(url, "/v1/models", bench.keys.secondary)).status).toBe(200);
    expect(bench.proxy.requests.map((request) => request.keys)).toEqual([
      { authorization: "rejected" },
      {},
      { authorization: "secondary" },
    ]);
  });

  test("catalog content can be edited or replaced", async () => {
    bench.proxy.inject({
      path: ENHANCED_CATALOG,
      times: 1,
      rewrite: ({ models }) => ({ models: models.filter((model: { slug: string }) => model.slug === CHAT) }),
    });
    const edited = await json(catalog());
    expect(edited.models.map((model: { slug: string }) => model.slug)).toEqual([CHAT]);
    expect((await json(catalog())).models).toHaveLength(4);

    const data = [{ id: CODEX, object: "model", owned_by: "anthropic" }];
    bench.proxy.inject({ path: OWNERSHIP_CATALOG, respond: { body: { object: "list", data } } });
    const replaced = await send(bench.proxy.url("main"), "/v1/models", bench.keys.primary);
    expect((await json(replaced)).data).toEqual(data);
    expect(bench.proxy.requests.at(-1)?.cpa).toBeNull();
    expect(bench.proxy.injections).toMatchObject([
      { action: "rewrite" },
      { action: "respond", detail: "200" },
    ]);
  });

  test("a status with headers replaces the answer on one port only", async () => {
    const injection = bench.proxy.inject({
      port: "main",
      path: "/v1/responses",
      headers: { "retry-after": "3" },
      respond: { status: 529, body: "<html>busy</html>" },
    });
    const refused = await ask(CODEX);
    expect(refused.status).toBe(529);
    expect(refused.headers.get("retry-after")).toBe("3");
    expect(await refused.text()).toBe("<html>busy</html>");
    expect(bench.upstreams.codex.requests).toEqual([]);
    expect((await readStream(await ask(CODEX, {}, "team"))).status).toBe(200);
    expect(injection.fired).toBe(1);

    injection[Symbol.dispose]();
    expect((await readStream(await ask(CODEX))).status).toBe(200);
  });

  test("headers can be added to a real answer", async () => {
    bench.proxy.inject({ path: "/v1/responses", headers: { "x-injected": "yes" } });
    const reply = await readStream(await ask(CODEX));
    expect(reply.headers.get("x-injected")).toBe("yes");
    expect(reply.events.at(-1).type).toBe("response.completed");
    expect(only(bench.proxy.injections)).toMatchObject({ action: "headers", detail: "x-injected" });
  });

  test("a redirect points at another port and mount prefix", async () => {
    const to = `${bench.proxy.url("team")}/v1/responses`;
    bench.proxy.inject({ port: "main", redirect: { status: 308, to } });
    const refused = await ask(CODEX, { redirect: "manual" });
    expect([refused.status, refused.headers.get("location")]).toEqual([308, to]);
    // A client that does not follow never reaches the second port.
    expect(bench.proxy.requests.filter((request) => request.port === "team")).toEqual([]);
    expect(only(bench.proxy.injections)).toMatchObject({
      action: "redirect",
      detail: "308 to /team/v1/v1/responses",
    });

    // A client that follows does arrive, so an empty second port is meaningful. Its key is dropped on the way.
    expect((await ask(CODEX, { redirect: "follow" })).status).toBe(401);
    expect(bench.proxy.requests.filter((request) => request.port === "team")).toMatchObject([{ keys: {} }]);
  });

  test("an answer can be held back until released", async () => {
    const gate = Promise.withResolvers<void>();
    bench.proxy.inject({ path: ENHANCED_CATALOG, delay: gate.promise });
    const response = catalog();
    expect(await pending(response)).toBe(true);
    expect(only(bench.proxy.requests).cpa).toBeNull();
    gate.resolve();
    expect((await response).status).toBe(200);
    expect(only(bench.proxy.injections)).toMatchObject({
      action: "delay",
      request: bench.proxy.requests[0]?.id,
    });
  });

  test("handshakes have their own injections", async () => {
    // Neither one touches the other kind of request.
    const post = bench.proxy.inject({ path: "/v1/responses", respond: { status: 503 } });
    const upgrade = { path: "/v1/responses", upgrade: true, times: 1 };
    for (const [injection, client, cpa] of [
      [{ respond: { status: 403 } }, { status: 403, outcome: "complete" }, null],
      [{ redirect: { to: bench.proxy.url("team") } }, { status: 307, outcome: "complete" }, null],
      [{ cut: "before-headers" }, { status: null, outcome: "cut" }, { status: 101 }],
    ] as const) {
      const injected = bench.proxy.inject({ ...upgrade, ...injection });
      expect(await opens(openSocket())).toBe(false);
      expect(injected.fired).toBe(1);
      expect(bench.proxy.requests.at(-1)).toMatchObject({ upgrade: true, messages: null, client });
      if (cpa) expect(bench.proxy.requests.at(-1)?.cpa).toMatchObject(cpa);
      else expect(bench.proxy.requests.at(-1)?.cpa).toBeNull();
    }
    expect(bench.proxy.injections.map(({ action, detail }) => `${action} ${detail}`)).toEqual([
      "respond 403",
      "redirect 307 to /team/v1",
      "cut before-headers",
    ]);

    // A WebSocket that breaks right after it opened.
    bench.proxy.inject({ ...upgrade, cut: "after-headers" });
    const broken = openSocket();
    expect(await opens(broken)).toBe(true);
    const closed = Promise.withResolvers<void>();
    broken.onclose = () => closed.resolve();
    await closed.promise;

    const gate = Promise.withResolvers<void>();
    bench.proxy.inject({ ...upgrade, delay: gate.promise, headers: { "x-injected": "yes" } });
    const held = openSocket();
    const opened = opens(held);
    expect(await pending(opened)).toBe(true);
    expect(bench.proxy.requests.at(-1)?.cpa).toBeNull();
    gate.resolve();
    expect(await opened).toBe(true);
    expect((await askOver(held)).at(-1)?.type).toBe("response.completed");
    held.close();

    expect(post.fired).toBe(0);
    expect((await ask(CODEX)).status).toBe(503);
    expect(() => bench.proxy.inject({ upgrade: true, rewrite: (body) => body })).toThrow();
  });

  const proxyFor = (port: number) =>
    startProxy(`http://127.0.0.1:${port}`, [{ name: "team", mount: "/team/v1" }], new Recorder(bench.labels));
  const completed =
    'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}';
  const delta = 'data: {"type":"response.output_text.delta","delta":"response.completed"}\n\n';
  test.each([
    ["/v1/responses", `${completed}\n\n`, "complete"],
    ["/v1/responses", `${completed}\n`, "closed"],
    ["/v1/responses", delta, "closed"],
    ["/v1/messages?beta=true", 'event: message_stop\r\ndata: {"type":"message_stop"}\r\n\r\n', "complete"],
    ["/v1/chat/completions", "data: [DONE]\n\n", "complete"],
  ] as const)("client leaves %s after reading %j, before HTTP EOF", async (path, frame, outcome) => {
    // Split the event across writes. Never send HTTP EOF: only the client can end this exchange.
    const split = Math.floor(frame.length / 2);
    const more = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const server = createServer(async (request, response) => {
      request.resume();
      response.once("close", closed.resolve);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.flushHeaders();
      response.write(frame.slice(0, split));
      await more.promise;
      response.write(frame.slice(split));
    });
    await using target = await listen(server);
    await using proxy = await proxyFor(target.port);
    const reply = await send(proxy.url("team"), path, bench.keys.primary, { stream: true });
    let text = "";
    const decoder = new TextDecoder();
    for await (const chunk of reply.body ?? []) {
      text += decoder.decode(chunk, { stream: true });
      if (text.length === split) more.resolve();
      if (text.length >= frame.length) break;
    }
    expect(text).toBe(frame);
    await closed.promise;
    expect(only(proxy.requests).client).toEqual({ status: 200, outcome });
  });

  test("an upstream cut before the terminal event is not a client cancellation", async () => {
    const cut = Promise.withResolvers<void>();
    const server = createServer(async (request, response) => {
      request.resume();
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.flushHeaders();
      response.write(delta);
      await cut.promise;
      response.socket?.destroy();
    });
    await using target = await listen(server);
    await using proxy = await proxyFor(target.port);
    const reply = await send(proxy.url("team"), "/v1/responses", bench.keys.primary, { stream: true });
    cut.resolve();
    await expect(reply.text()).rejects.toThrow();
    expect(only(proxy.requests).client).toEqual({ status: 200, outcome: "cut" });
  });

  test("the client side breaks before or after the response headers", async () => {
    bench.proxy.inject({ path: "/v1/responses", times: 1, cut: "before-headers" });
    await expect(ask(CODEX)).rejects.toThrow();
    bench.proxy.inject({ path: "/v1/responses", times: 1, cut: "after-headers" });
    const response = await ask(CODEX);
    expect(response.status).toBe(200);
    expect((await readStream(response)).broken).toBe(true);

    expect(bench.proxy.requests.map((request) => request.client)).toEqual([
      { status: null, outcome: "cut" },
      { status: 200, outcome: "cut" },
    ]);
    expect(bench.proxy.injections).toMatchObject([
      { action: "cut", detail: "before-headers" },
      { action: "cut", detail: "after-headers" },
    ]);
    // Both requests had really been delivered.
    expect(bench.upstreams.codex.requests).toHaveLength(2);
  });

  test("an injection must have one clear effect", () => {
    expect(() => bench.proxy.inject({ path: "/v1/models" })).toThrow();
    expect(() => bench.proxy.inject({ cut: "after-headers", respond: {} })).toThrow();
  });
});

test.each(["http", "https"])(
  "an %s listener gives back a port on which OMP looks for others",
  async (scheme) => {
    const tls = selfSigned();
    const server = scheme === "http" ? createServer() : createTlsServer(tls);
    server.on("request", (_request, response) => response.end("arrived"));
    // The system decides about the port, so the first answer is replaced.
    const address = server.address.bind(server);
    let asked = 0;
    server.address = () => {
      asked += 1;
      const real = address() as AddressInfo;
      return asked === 1 ? { ...real, port: 11434 } : real;
    };
    await using listener = await listen(server);
    expect(listener.port).not.toBe(11434);
    const url = `${scheme}://127.0.0.1:${listener.port}`;
    expect(await (await fetch(url, { tls: { ca: tls.cert } })).text()).toBe("arrived");
  },
);

test("records hold equality labels and facts, but no keys or content", async () => {
  const { primary, secondary, rejected } = bench.keys;
  await (await ask(CODEX)).text();
  await (await ask(CODEX)).text();
  await (await fetch(`${bench.proxy.url("main")}/v1beta/models?key=${secondary}`)).text();
  await (await send(bench.proxy.url("main"), "/v1/models", rejected)).text();
  const headers = {
    "x-api-key": primary,
    "x-goog-api-key": secondary,
    "cf-aig-authorization": `Bearer ${rejected}`,
  };
  await (await fetch(`${bench.proxy.url("main")}/v1/models`, { headers })).text();

  const [first, second, query, , other] = bench.proxy.requests;
  expect(other?.keys).toEqual({
    "x-api-key": "primary",
    "x-goog-api-key": "secondary",
    "cf-aig-authorization": "rejected",
  });
  expect(first?.body?.instructions).toMatch(/^instructions#\d+$/);
  expect(second?.body?.instructions).toBe(first?.body?.instructions as string);
  expect(bench.upstreams.codex.requests[0]?.body?.instructions).toBe(first?.body?.instructions as string);
  expect(first?.probe).toEqual({ prompts: 1 });
  expect(query).toMatchObject({ path: "/v1beta/models?key=secondary", keys: { "query:key": "secondary" } });

  const evidence = JSON.stringify(bench.evidence());
  for (const secret of [primary, secondary, rejected, "sk-bench-", PROMPT, INSTRUCTIONS]) {
    expect(evidence).not.toContain(secret);
  }
});
