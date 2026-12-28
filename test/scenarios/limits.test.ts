import { expect } from "bun:test";
import { startBench } from "../bench/index.ts";
import { ENHANCED_CATALOG } from "../bench/proxy.ts";
import { scenario } from "../runner/scenario.ts";
import { PROTOCOL_CASES } from "./protocol-cases.ts";
import { CONFIG, signIn } from "./support.ts";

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

for (const { name, owners, channel, path, outputLimit, unknownOutputLimit } of PROTOCOL_CASES) {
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
          path,
          {
            limit: known ? expected.maxTokens : unknownOutputLimit,
            image: expected.input.includes("image"),
          },
        ],
      ]);
    }
  });
}
