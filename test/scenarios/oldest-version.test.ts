import { expect } from "bun:test";
import { startBench } from "../bench/index.ts";
import { ENHANCED_CATALOG } from "../bench/proxy.ts";
import { scenario } from "../runner/scenario.ts";
import { PROTOCOL_CASES, pathOf } from "./protocol-cases.ts";
import { command, formats, ompLogin, SNAPSHOT, statusOf, WEBSOCKETS } from "./support.ts";

/** What this version cannot announce, because it knows neither of them. */
const NEWER = ["supports_reasoning_effort_updates", "supports_openai_grammar_tools"];

scenario("D11", async (s) => {
  const channels = PROTOCOL_CASES.map(({ channel }) => channel);
  const bench = await s.use(startBench({ version: "7.1.3", channels }));
  const announced: Record<string, unknown>[] = [];
  bench.proxy.inject({
    path: ENHANCED_CATALOG,
    rewrite: (catalog) => {
      announced.push(...catalog.models);
      return catalog;
    },
  });
  // OMP itself allows everything, so only the model list stands in the way.
  const omp = await s.omp({ settings: { [WEBSOCKETS]: true } });
  const { exitCode, output } = await ompLogin(omp, bench.proxy.url("main"), bench.keys.primary);
  expect([exitCode, output]).toEqual([0, expect.stringMatching(/4\s+models\s+are\s+available/)]);
  const models = PROTOCOL_CASES.map(({ model }) => model);
  const rows = announced.filter(({ slug }) => models.includes(String(slug)));
  expect(rows).toHaveLength(models.length);
  for (const row of rows) for (const name of NEWER) expect(row).not.toHaveProperty(name);

  const [byDefault] = PROTOCOL_CASES;
  if (!byDefault) throw new Error("There is no default protocol");
  await using rpc = await omp.rpc({ args: ["--model", `cliproxyapi/${byDefault.model}`] });
  /** Choose a model, send one message and return the one request that it made. */
  const talk = async (modelId: string, level: string) => {
    await rpc.request({ type: "set_model", provider: "cliproxyapi", modelId });
    await rpc.request({ type: "set_thinking_level", level });
    bench.proxy.requests.length = 0;
    expect([modelId, await rpc.prompt("Hello")]).toMatchObject([
      modelId,
      { status: "completed", text: "OK" },
    ]);
    expect(bench.proxy.requests).toMatchObject([
      { method: "POST", upgrade: false, client: { status: 200 }, body: { model: modelId } },
    ]);
    return bench.proxy.requests[0];
  };
  const first = await talk(byDefault.model, "low");
  expect(first?.path).toBe("/v1/responses");

  const shown = (await command(rpc, "/cpa routing on")).at(-1);
  expect(shown).toContain("Routing by model owner: on\n");
  for (const protocol of PROTOCOL_CASES) {
    const request = await talk(protocol.model, "high");
    expect(request?.path).toBe(pathOf(protocol, protocol.model));
    if (protocol !== byDefault) continue;
    // Whatever the list does not name counts as not supported. So the new level is an ordinary one.
    expect(request?.body?.effort).toBe("high");
    expect(request?.body?.turns.map(({ kind }) => kind)).not.toContain("configuration_update");
    expect(formats({ body: request?.body ?? null }).edit).toBe("function");
    expect(await statusOf(rpc)).toMatchObject({
      Transport: "SSE, because CLIProxyAPI does not announce WebSockets for this model",
      "Thinking level updates": expect.stringMatching(/^off, /),
      "Native grammar tools": expect.stringMatching(/^off, /),
    });
  }
  const snapshot = JSON.parse((await omp.readAgentFile(SNAPSHOT)) ?? "{}");
  const flags = { websockets: false, grammarTools: false };
  expect(snapshot.rows).toMatchObject(Object.fromEntries(models.map((model) => [model, flags])));
});
