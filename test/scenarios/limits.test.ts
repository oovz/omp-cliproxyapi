import { expect } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Bench, startBench } from "../bench/index.ts";
import { ENHANCED_CATALOG } from "../bench/proxy.ts";
import type { RpcSession } from "../drivers/rpc.ts";
import { scenario } from "../runner/scenario.ts";
import { PROTOCOL_CASES, pathOf } from "./protocol-cases.ts";
import { CONFIG, notices, signIn } from "./support.ts";

const IMAGE = {
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
};
/** How the four protocols mark an image. Quotes inside a text are escaped, so a text about one does not match. */
const IMAGE_PART = /"(input_image|image_url|inline_?data)":|"type":"(input_image|image_url|image)"/i;

interface Expected {
  contextWindow: number;
  maxContextWindow?: number;
  maxTokens: number;
  input: string[];
}

const UNKNOWN: Expected = { contextWindow: 128_000, maxTokens: 16_384, input: ["text"] };

/** What CLIProxyAPI announces, what OMP should make of it, and whether the output limit is a known one. */
const MODELS: Record<string, { announced: object; expected: Expected; known?: true }> = {
  "limits/complete": {
    announced: {
      ...{ context_window: 200_000, max_context_window: 400_000, max_tokens: 5_000 },
      input_modalities: ["text", "image"],
    },
    expected: {
      ...{ contextWindow: 200_000, maxContextWindow: 400_000, maxTokens: 5_000 },
      input: ["text", "image"],
    },
    known: true,
  },
  "limits/missing": { announced: {}, expected: UNKNOWN },
  "limits/negative": {
    announced: { context_window: -1, max_context_window: -1, max_tokens: -1, input_modalities: ["text"] },
    expected: UNKNOWN,
  },
  "limits/invalid": {
    announced: { context_window: "200000", max_context_window: 0, max_tokens: 1.5, input_modalities: [] },
    expected: UNKNOWN,
  },
};

function numberAt(body: unknown, field: string): number | null {
  let value = body;
  for (const name of field.split(".")) value = (value as Record<string, unknown> | undefined)?.[name];
  return typeof value === "number" ? value : null;
}

for (const protocol of PROTOCOL_CASES) {
  const { name, owners, channel, outputLimit, unknownOutputLimit } = protocol;
  scenario(`P1/${name}`, async (s) => {
    const ids = Object.keys(MODELS);
    const bench = await s.use(
      startBench({
        channels: [{ ...channel, models: ids.map((alias) => ({ name: "unknown-model", alias })) }],
        probe: ({ body }) => ({
          limit: numberAt(body, outputLimit),
          image: IMAGE_PART.test(JSON.stringify(body) ?? ""),
        }),
      }),
    );
    const omp = await s.omp();
    await omp.writeAgentFile(CONFIG, JSON.stringify({ routeByModelFamily: owners.length > 0 }));
    const announced = bench.proxy.inject({
      path: ENHANCED_CATALOG,
      rewrite: ({ models }) => ({
        models: models.map(({ slug, display_name, visibility }: Record<string, string>) => ({
          ...{ slug, display_name, visibility },
          ...MODELS[slug ?? ""]?.announced,
        })),
      }),
    });
    await signIn(omp, bench);
    expect(announced.fired).toBe(1);

    await using rpc = await omp.rpc({ args: ["--model", `cliproxyapi/${ids[0]}`] });
    const { models } = await rpc.request<{ models: ({ id: string; provider: string } & Expected)[] }>({
      type: "get_available_models",
    });
    const listed = models.filter(({ provider }) => provider === "cliproxyapi");
    const limits = listed.map(({ id, contextWindow, maxContextWindow, maxTokens, input }) => [
      id,
      { contextWindow, maxContextWindow, maxTokens, input },
    ]);
    expect(Object.fromEntries(limits)).toEqual(
      Object.fromEntries(Object.entries(MODELS).map(([id, { expected }]) => [id, expected])),
    );

    for (const [modelId, { expected, known }] of Object.entries(MODELS)) {
      bench.proxy.requests.length = 0;
      await rpc.request({ type: "new_session" });
      await rpc.request({ type: "set_model", provider: "cliproxyapi", modelId });
      const turn = await rpc.prompt("What is this?", { images: [IMAGE] });
      expect([modelId, turn]).toMatchObject([modelId, { status: "completed", text: "OK" }]);
      // For a model without images OMP may ask another one to describe it. That is a request of its own.
      const sent = bench.proxy.requests.filter(({ body }) => body?.model === modelId);
      expect(sent.map((request) => [request.path, request.probe])).toEqual([
        [
          pathOf(protocol, modelId),
          {
            limit: known ? expected.maxTokens : unknownOutputLimit,
            image: expected.input.includes("image"),
          },
        ],
      ]);
    }
  });
}

const select = (id: string) => ["--model", `cliproxyapi/${id}`];

/** What `/cpa status` says about the limits of the current model, by label. */
async function limits(rpc: RpcSession): Promise<Record<string, string | undefined>> {
  const [text = ""] = notices((await rpc.prompt("/cpa status")).frames);
  const lines = text.split("\n").map((line) => line.split(/: (.*)/s, 2));
  const found: Record<string, string | undefined> = Object.fromEntries(lines);
  return Object.fromEntries(
    Object.entries({ window: "Context window", output: "Output limit", input: "Input types" })
      .concat([["levels", "Thinking levels"]])
      .map(([name, label]) => [name, found[label]]),
  );
}

/** Change what CLIProxyAPI announces about some models. */
const announce = (bench: Bench, changes: Record<string, object>) =>
  bench.proxy.inject({
    path: ENHANCED_CATALOG,
    rewrite: ({ models, ...rest }) => ({
      ...rest,
      models: models.map((row: { slug: string }) => ({ ...row, ...changes[row.slug] })),
    }),
  });

const LEVELS = { supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] };
const ANNOUNCED = {
  context_window: 200_000,
  max_context_window: 200_000,
  input_modalities: ["text"],
  ...LEVELS,
};

scenario("P2", "models named like a search service and like nothing known can use tools", async (s) => {
  const names = ["deepseek", "opaque-alias"];
  const bench = await s.use(
    startBench({ channels: [{ kind: "codex", models: names.map((alias) => ({ name: "m", alias })) }] }),
  );
  const announced = announce(bench, Object.fromEntries(names.map((name) => [name, ANNOUNCED])));
  const omp = await s.omp();
  // Control: the same name at a provider that says nothing about tools.
  const api = "openai-responses";
  const direct = { baseUrl: `${bench.proxy.url("main")}/v1`, api, apiKey: bench.keys.primary };
  const models = [{ id: "deepseek", reasoning: false }];
  await omp.writeAgentFile("models.yml", JSON.stringify({ providers: { direct: { ...direct, models } } }));
  await writeFile(join(omp.projectDir, "note.txt"), "A note\n");
  await signIn(omp, bench);
  expect(announced.fired).toBe(1);

  await using rpc = await omp.rpc({ args: select("deepseek") });
  for (const modelId of names) {
    bench.proxy.requests.length = 0;
    await rpc.request({ type: "new_session" });
    await rpc.request({ type: "set_model", provider: "cliproxyapi", modelId });
    bench.upstreams.codex.enqueue({ tools: [{ name: "read", arguments: { path: "note.txt" } }] });
    const turn = await rpc.prompt("Read the note");
    expect([modelId, turn]).toMatchObject([modelId, { status: "completed", text: "OK" }]);
    const ends = turn.frames.filter(({ type }) => type === "tool_execution_end");
    expect(ends).toMatchObject([{ toolName: "read", isError: false }]);
    expect(bench.proxy.requests.map(({ body }) => body?.tools.some(({ name }) => name === "read"))).toEqual([
      true,
      true,
    ]);
    expect(bench.proxy.requests[1]?.body?.turns.map(({ kind }) => kind)).toContain("function_call_output");
    expect(await limits(rpc)).toEqual({
      window: "200,000 tokens",
      output: "16,384 tokens, only for OMP itself. Requests name no limit",
      input: "text",
      levels: "low, high",
    });
    expect(bench.proxy.requests).toHaveLength(2);
  }

  bench.proxy.requests.length = 0;
  await rpc.request({ type: "new_session" });
  await rpc.request({ type: "set_model", provider: "direct", modelId: "deepseek" });
  await rpc.prompt("Hello");
  expect(bench.proxy.requests.map(({ body }) => body?.tools)).toEqual([[]]);
});

scenario("P2", "the status shows what OMP changes because of a name", async (s) => {
  const names = ["gpt-5.4", "gpt-6.3-astra"];
  const bench = await s.use(
    startBench({ channels: [{ kind: "codex", models: names.map((alias) => ({ name: "m", alias })) }] }),
  );
  announce(bench, Object.fromEntries(names.map((name) => [name, ANNOUNCED])));
  const omp = await s.omp();
  // Settings of the user do not prevent it.
  const override = { contextWindow: 150_000, input: ["text"] };
  const modelOverrides = Object.fromEntries(names.map((name) => [name, override]));
  await omp.writeAgentFile("models.yml", JSON.stringify({ providers: { cliproxyapi: { modelOverrides } } }));
  await signIn(omp, bench);
  // The comparison must not depend on a refresh in the same process.
  await using rpc = await omp.rpc({ args: select("gpt-5.4") });
  bench.reset();
  expect(await limits(rpc)).toMatchObject({
    window: "1,000,000 tokens. CLIProxyAPI announces 200,000",
    input: "text",
  });
  await rpc.request({ type: "set_model", provider: "cliproxyapi", modelId: "gpt-6.3-astra" });
  expect(await limits(rpc)).toMatchObject({
    window: "150,000 tokens. CLIProxyAPI announces 200,000",
    input: "text, image, audio. CLIProxyAPI announces text",
  });
  expect(bench.proxy.requests).toEqual([]);
});

interface PricedModel {
  provider: string;
  id: string;
  cost: Record<string, number>;
}

/** The example of a README that contains `modelOverrides`. */
async function readmeExample(file: string): Promise<string> {
  const readme = await readFile(join(import.meta.dir, "../..", file), "utf8");
  const blocks = [...readme.matchAll(/```yaml\r?\n(.*?)```/gs)].map(([, block = ""]) => block);
  const examples = blocks.filter((block) => block.includes("modelOverrides"));
  expect(examples).toHaveLength(1);
  return examples[0] ?? "";
}

scenario(
  "P3",
  "the example of the README changes prices, limits, input types and instructions",
  async (s) => {
    const models = ["team/my-model", "gpt-5.5"].map((alias) => ({ name: "m", alias }));
    const bench = await s.use(
      startBench({
        channels: [{ kind: "codex", models }],
        probe: ({ body }) => ({
          image: IMAGE_PART.test(JSON.stringify(body) ?? ""),
          limit: numberAt(body, "max_output_tokens"),
        }),
      }),
    );
    announce(bench, { "team/my-model": ANNOUNCED, "gpt-5.5": ANNOUNCED });
    const example = await readmeExample("README.md");
    expect(await readmeExample("README.zh-CN.md")).toBe(example);
    const omp = await s.omp();
    // Control: OMP knows prices for this name and gives them to a provider that states none.
    const direct = {
      ...{ baseUrl: `${bench.proxy.url("main")}/v1`, api: "openai-responses", apiKey: bench.keys.primary },
      models: [{ id: "gpt-5.5", reasoning: false }],
    };
    await omp.writeAgentFile("models.yml", JSON.stringify({ providers: { direct } }));
    await signIn(omp, bench);

    const prices = async (rpc: RpcSession, from = "cliproxyapi") => {
      const { models } = await rpc.request<{ models: PricedModel[] }>({ type: "get_available_models" });
      const own = models.filter(({ provider }) => provider === from);
      return Object.fromEntries(own.map(({ id, cost }) => [id, cost]));
    };
    const ask = async (rpc: RpcSession) => {
      bench.proxy.requests.length = 0;
      const turn = await rpc.prompt("What is this?", { images: [IMAGE] });
      expect(turn).toMatchObject({ status: "completed", text: "OK" });
      // Without image input OMP may ask another model to describe the image.
      return bench.proxy.requests.find(({ body }) => body?.model === "team/my-model");
    };
    const UNPRICED = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    {
      // Control: the same model without the example.
      await using rpc = await omp.rpc({ args: select("team/my-model") });
      expect(await prices(rpc)).toEqual({ "team/my-model": UNPRICED, "gpt-5.5": UNPRICED });
      expect((await prices(rpc, "direct"))["gpt-5.5"]?.input).toBeGreaterThan(0);
      const sent = await ask(rpc);
      expect(sent?.probe).toEqual({ image: false, limit: null });
      expect(sent?.body?.instructions).not.toBeNull();
      expect(await limits(rpc)).toMatchObject({ window: "200,000 tokens", input: "text" });
    }

    await omp.writeAgentFile("models.yml", example);
    await using rpc = await omp.rpc({ args: select("team/my-model") });
    expect(await prices(rpc)).toEqual({
      "team/my-model": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
      "gpt-5.5": UNPRICED,
    });
    const sent = await ask(rpc);
    expect(sent?.probe).toEqual({ image: true, limit: 100_000 });
    expect(sent?.body?.instructions).toBeNull();
    expect(sent?.body?.turns[0]).toMatchObject({ role: "developer" });
    const { cost } = await rpc.request<{ cost: number }>({ type: "get_session_stats" });
    expect(cost).toBeGreaterThan(0);
    expect(await limits(rpc)).toEqual({
      window: "400,000 tokens. CLIProxyAPI announces 200,000",
      output: "100,000 tokens",
      input: "text, image. CLIProxyAPI announces text",
      levels: "low, high",
    });
  },
);

scenario("P3", "a model with another protocol in modelOverrides is refused", async (s) => {
  const bench = await s.use(startBench());
  const omp = await s.omp();
  const modelOverrides = { "acme/coder": { api: "openai-completions" } };
  await omp.writeAgentFile("models.yml", JSON.stringify({ providers: { cliproxyapi: { modelOverrides } } }));
  await signIn(omp, bench);
  bench.reset();
  await using rpc = await omp.rpc({ args: select("acme/coder") });
  const turn = await rpc.prompt("Hello");
  const reason = expect.stringContaining(
    'If "modelOverrides" in the OMP model settings contains "api", remove',
  );
  expect(turn).toMatchObject({ status: "error", error: reason });
  // For the other protocol OMP first tries out what the model can do. Every attempt is refused as well.
  expect([...new Set(notices(turn.frames))]).toEqual([reason]);
  expect(bench.proxy.requests).toEqual([]);
  const refreshed = notices((await rpc.prompt("/cpa refresh")).frames).join();
  expect(refreshed).toContain("1 model is available");
  expect(refreshed).toContain("modelOverrides");
  expect(refreshed).toContain("api");
  expect(bench.proxy.requests).toMatchObject([
    { method: "GET", path: expect.stringMatching(ENHANCED_CATALOG) },
  ]);
  // Only that model.
  await rpc.request({ type: "set_model", provider: "cliproxyapi", modelId: "acme/writer" });
  expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
});
