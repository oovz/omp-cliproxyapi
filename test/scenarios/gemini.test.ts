import { expect } from "bun:test";
import { join } from "node:path";
import { type Bench, type ChannelModel, startBench } from "../bench/index.ts";
import type { RpcTurn } from "../drivers/rpc.ts";
import { type Scenario, scenario } from "../runner/scenario.ts";
import { CONFIG, notices, signIn } from "./support.ts";

const MODEL = "acme/gem";
const select = (id: string) => ["--model", `cliproxyapi/${id}`];
const pathOf = (id: string) => `/v1beta/models/${id}:streamGenerateContent?alt=sse`;
const posts = (bench: Bench) => bench.proxy.requests.filter(({ method }) => method === "POST");

async function start(s: Scenario, models: Partial<ChannelModel>[] = [{ alias: MODEL }], settings = {}) {
  const bench = await s.use(
    startBench({
      channels: [
        { kind: "gemini", models: models.map((model) => ({ name: "gemini-test", alias: "", ...model })) },
      ],
      // Makes CLIProxyAPI begin its answer before the upstream has answered.
      config: { streaming: { "keepalive-seconds": 1, "send-keepalive-before-ft": true } },
    }),
  );
  const omp = await s.omp({ settings });
  await omp.writeAgentFile(CONFIG, JSON.stringify({ routeByModelFamily: true }));
  await signIn(omp, bench);
  bench.reset();
  return { bench, omp, upstream: bench.upstreams.gemini };
}

/** The replies of a turn as OMP recorded them. */
const replies = ({ frames }: RpcTurn) =>
  frames
    .filter(({ type }) => type === "message_end")
    .map(({ message }) => message as { role: string; model: string; content: object[]; errorStatus?: number })
    .filter(({ role }) => role === "assistant");

scenario("R2/gemini", "a tool is declared, called once and answered", async (s) => {
  const { bench, omp, upstream } = await start(s);
  await Bun.write(join(omp.projectDir, "note.txt"), "A note");
  upstream.enqueue({ tools: [{ name: "read", arguments: { path: "note.txt" } }] }, { text: "It says so" });
  await using rpc = await omp.rpc({ args: select(MODEL) });
  const turn = await rpc.prompt("Read note.txt");
  expect(turn).toMatchObject({ status: "completed", text: "It says so" });
  expect(turn.frames.filter(({ type }) => type === "tool_execution_end")).toMatchObject([
    { toolName: "read", isError: false },
  ]);
  expect(await rpc.prompt("Thanks")).toMatchObject({ status: "completed", text: "OK" });

  expect(bench.proxy.requests).toMatchObject(
    Array(3).fill({ path: pathOf(MODEL), keys: { "x-goog-api-key": "primary" }, client: { status: 200 } }),
  );
  for (const requests of [bench.proxy.requests, upstream.requests]) {
    expect(requests[0]?.body?.tools).toContainEqual({ type: "function", name: "read" });
    const [one = [], two = [], three = []] = requests.map(({ body }) => body?.turns);
    expect(two.slice(0, one.length)).toEqual(one);
    expect(three.slice(0, two.length)).toEqual(two);
    const [called, result, ...more] = two.slice(one.length);
    expect(called).toEqual({ kind: "tool_call", call: expect.any(String) });
    expect([result, ...more]).toEqual([{ kind: "tool_result", call: called?.call }]);
  }
});

scenario("R2/gemini", "a model ID that would change the address is refused", async (s) => {
  const ids = ["acme/what?", "acme/50%", "acme/../gem"];
  const { bench, omp } = await start(s, [{ alias: MODEL }, ...ids.map((alias) => ({ alias }))]);
  for (const modelId of ids) {
    // Each unsafe ID has to produce the warning independently, even when the text is identical.
    await using rpc = await omp.rpc({ args: select(MODEL) });
    await rpc.request({ type: "set_model", provider: "cliproxyapi", modelId });
    const turn = await rpc.prompt("Hello");
    expect([modelId, turn]).toMatchObject([
      modelId,
      { status: "error", error: expect.stringContaining("Give the model another alias in CLIProxyAPI") },
    ]);
    expect(notices(turn.frames)).toEqual([String(turn.error)]);
    expect(turn.frames.filter(({ type }) => type.startsWith("auto_retry"))).toEqual([]);
    expect(bench.proxy.requests).toEqual([]);
    await rpc.request({ type: "set_model", provider: "cliproxyapi", modelId: MODEL });
    expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
    expect(bench.proxy.requests).toMatchObject([
      { path: pathOf(MODEL), keys: { "x-goog-api-key": "primary" } },
    ]);
    bench.reset();
  }
});

const google = (code: number, message: string, status: string) => ({ error: { code, message, status } });

scenario("B7", "an error after a keep-alive", async (s) => {
  const { bench, omp, upstream } = await start(s, undefined, { "retry.enabled": false });
  await using rpc = await omp.rpc({ args: select(MODEL) });
  for (const [status, body, shown] of [
    [503, google(503, "Try another model", "UNAVAILABLE"), "Try another model (UNAVAILABLE)"],
    [429, google(429, "The quota is used up", "RESOURCE_EXHAUSTED"), "The quota is used up"],
    [500, "no JSON at all", "no JSON at all (INTERNAL)"],
  ] as const) {
    bench.reset();
    upstream.enqueue({ delay: 1_500, status, body });
    const turn = await rpc.prompt("Hello");
    expect(turn).toMatchObject({ status: "error", error: expect.stringContaining(shown) });
    expect(turn.error).not.toContain("finish reason");
    expect(replies(turn)).toMatchObject([{ content: [], errorStatus: status }]);
    // CLIProxyAPI had already answered with 200 when the upstream failed.
    expect(posts(bench)).toMatchObject([{ client: { status: 200 } }]);
    expect(upstream.requests).toMatchObject([{ faults: ["delay", `status:${status}`] }]);
  }
});

scenario("B7", "an error after a part of the reply", async (s) => {
  const { bench, omp, upstream } = await start(s, undefined, { "retry.enabled": false });
  await using rpc = await omp.rpc({ args: select(MODEL) });
  for (const [status, text] of [
    [503, "UNAVAILABLE"],
    [429, "RESOURCE_EXHAUSTED"],
  ] as const) {
    bench.reset();
    const body = google(status, "Stopped halfway", text);
    upstream.enqueue({ text: "Half of it", event: { after: "text", body } });
    const turn = await rpc.prompt("Hello");
    expect(turn).toMatchObject({
      ...{ status: "error", error: expect.stringContaining(`Stopped halfway (${text})`) },
    });
    expect(replies(turn)).toMatchObject([
      { content: [{ type: "text", text: "Half of it" }], errorStatus: status },
    ]);
    expect(posts(bench)).toMatchObject([{ client: { status: 200 } }]);
    expect(upstream.requests).toMatchObject([{ faults: ["event:text"] }]);
  }
});

scenario("B7", "a reply that only mentions such an error arrives as it is", async (s) => {
  const { bench, omp, upstream } = await start(s);
  const text = `Look:\n\n${JSON.stringify(google(503, "busy", "UNAVAILABLE"))}\n\nThat is all.`;
  upstream.enqueue({ text });
  await using rpc = await omp.rpc({ args: select(MODEL) });
  expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text });
  expect(posts(bench)).toHaveLength(1);
});

scenario("B7", "a reply that the server continues", async (s) => {
  const { bench, omp, upstream } = await start(s, undefined, { "retry.enabled": false });
  const end = { finishReason: "CONTINUATION", continuationToken: "token-1" };
  const body = { candidates: [{ content: { role: "model", parts: [{ text: "" }] }, ...end }] };
  upstream.enqueue({ text: "First, ", event: { after: "text", body } }, { text: "second" });
  await using rpc = await omp.rpc({ args: select(MODEL) });
  const turn = await rpc.prompt("Hello");
  expect(turn).toMatchObject({ status: "completed", text: "First, second" });
  expect(replies(turn)).toHaveLength(1);
  for (const requests of [posts(bench), upstream.requests]) {
    const tokens = requests.map(({ body }) => body?.fields.includes("continuationToken"));
    expect(tokens).toEqual([false, true]);
  }
});

scenario("P8/gemini", "a pair makes room when the conversation is too long, at every level", async (s) => {
  const thinking = { levels: ["low", "high"] };
  const { bench, omp, upstream } = await start(
    s,
    [
      { alias: "pair", thinking },
      { alias: "pair-thinking", thinking },
    ],
    { "retry.enabled": false },
  );
  const message = "The input token count (1196265) exceeds the maximum number of tokens allowed (1048575).";
  for (const [level, asked] of [
    ["off", "pair"],
    ["high", "pair-thinking"],
  ] as const) {
    await using rpc = await omp.rpc({ args: select("pair") });
    await rpc.request({ type: "set_thinking_level", level });
    // Enough that OMP has something to shorten.
    for (let turn = 0; turn < 3; turn += 1) await rpc.prompt("word ".repeat(30_000));
    bench.reset();
    upstream.enqueue({ status: 400, body: google(400, message, "INVALID_ARGUMENT") });
    const turn = await rpc.prompt("Hello");
    expect([level, turn.status]).toEqual([level, "completed"]);
    expect(turn.frames.map(({ type }) => type)).toContain("auto_compaction_end");
    expect(posts(bench)[0]).toMatchObject({ path: pathOf(asked), client: { status: 400 } });
    expect(upstream.requests[0]?.faults).toEqual(["status:400"]);
  }
});
