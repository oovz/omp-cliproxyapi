import { expect } from "bun:test";
import { join } from "node:path";
import { type Bench, type ChannelModel, startBench } from "../bench/index.ts";
import { ENHANCED_CATALOG } from "../bench/proxy.ts";
import type { Fact } from "../bench/record.ts";
import type { RpcSession } from "../drivers/index.ts";
import { type Scenario, scenario } from "../runner/scenario.ts";
import { PROTOCOL_CASES, type ProtocolCase, pathOf } from "./protocol-cases.ts";
import { ageModels, CONFIG, notices, SNAPSHOT, signIn, toolsRun, wrapped } from "./support.ts";

/** Time for anything OMP or the extension might still send. */
const SETTLE_MS = 2_000;

/** Parts of a request that hold the conversation or describe tools. They control nothing. */
const CONTENT = ["messages", "input", "contents", "system", "instructions", "systemInstruction", "tools"];

/**
 * Every field that has to do with reasoning, by its path, whatever the protocol. So a field that nobody
 * expected shows up as well.
 */
function reasoningFields(body: unknown): Record<string, Fact> {
  const found: Record<string, Fact> = {};
  const walk = (value: unknown, path: string[]) => {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const entries = Object.entries(value).filter(([name]) => path.length > 0 || !CONTENT.includes(name));
      for (const [name, child] of entries) walk(child, [...path, name]);
    } else if (/reason|think|effort/i.test(path.join("."))) found[path.join(".")] = value as Fact;
  };
  walk(body, []);
  return found;
}

/** The fields of a recorded request. */
const sentFields = ({ probe }: { probe: Record<string, Fact> }): Record<string, unknown> => probe;

interface Announced {
  slug: string;
  supported_reasoning_levels: { effort: string }[];
  [field: string]: unknown;
}

/** A signed-in profile with these models. `rewrite` changes what CLIProxyAPI announces about each. */
async function start(
  s: Scenario,
  { channel, owners }: ProtocolCase,
  models: ChannelModel[],
  rewrite?: (model: Announced) => object,
) {
  const bench = await s.use(
    startBench({
      channels: [{ ...channel, models }],
      probe: ({ body }) => reasoningFields(body),
    }),
  );
  const omp = await s.omp();
  await omp.writeAgentFile(CONFIG, JSON.stringify({ routeByModelFamily: owners.length > 0 }));
  if (rewrite) announce(bench, rewrite);
  await signIn(omp, bench);
  bench.proxy.requests.length = 0;
  return { bench, omp, upstream: bench.upstreams[channel.kind] };
}

const announce = (bench: Bench, change: (model: Announced) => object) =>
  bench.proxy.inject({
    path: ENHANCED_CATALOG,
    rewrite: ({ models, ...rest }) => ({ ...rest, models: models.map(change) }),
  });

const levels = (...efforts: string[]) => efforts.map((effort) => ({ effort }));
const select = (id: string) => ["--model", `cliproxyapi/${id}`];
const choose = (rpc: RpcSession, modelId: string) =>
  rpc.request({ type: "set_model", provider: "cliproxyapi", modelId });
const setLevel = (rpc: RpcSession, level: string) => rpc.request({ type: "set_thinking_level", level });
const state = (rpc: RpcSession) =>
  rpc.request<{ thinkingLevel?: string; thinkingLevels: string[]; model: { id: string } }>({
    type: "get_state",
  });
const status = async (rpc: RpcSession) => notices((await rpc.prompt("/cpa status")).frames).join("\n");

/** Send a message and return the one request it made. */
async function ask(bench: Bench, rpc: RpcSession) {
  bench.proxy.requests.length = 0;
  for (const { requests } of Object.values(bench.upstreams)) requests.length = 0;
  expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
  const [request, ...more] = bench.proxy.requests;
  expect(more).toEqual([]);
  if (!request) throw new Error("Nothing was sent");
  return request;
}

for (const protocol of PROTOCOL_CASES) {
  const { name, reasoning } = protocol;

  scenario(reasoning.scenario, `${name}: only levels of the protocol, each sent as chosen`, async (s) => {
    const known = ["minimal", "low", "medium", "high", "xhigh", "max"];
    const model = { name: "unknown-model", alias: "acme/thinker", thinking: { levels: known } };
    const announced: string[][] = [];
    const { bench, omp, upstream } = await start(s, protocol, [model], (row) => {
      announced.push(row.supported_reasoning_levels.map(({ effort }) => effort));
      // Not every version and channel announces these, so they are added here.
      const others = levels("persistent", "ultra", "none", "auto", "high", "new");
      const offered = [...others, ...row.supported_reasoning_levels.toReversed()];
      return { ...row, supported_reasoning_levels: offered, default_reasoning_level: "ultra" };
    });
    expect(announced).toEqual([known]);

    await using rpc = await omp.rpc({ args: select("acme/thinker") });
    const offered = Object.keys(reasoning.levels);
    const { thinkingLevel, thinkingLevels } = await state(rpc);
    // "off" and "auto" are OMP's own. With "auto" it chooses one of the others for every message.
    expect(thinkingLevels).toEqual(["off", "auto", ...offered]);
    expect(offered).toContain(thinkingLevel ?? "");

    for (const [level, value] of Object.entries(reasoning.levels)) {
      await setLevel(rpc, level);
      const request = await ask(bench, rpc);
      const path = pathOf(protocol, model.alias);
      expect([level, request.path, sentFields(request)[reasoning.field]]).toEqual([level, path, value]);
      expect([level, upstream.requests.map(({ body }) => body?.effort)]).toEqual([level, [level]]);
    }

    await setLevel(rpc, "off");
    expect((await state(rpc)).thinkingLevel).toBe("off");
    expect(sentFields(await ask(bench, rpc))).toEqual(reasoning.off);

    // OMP turns a level that the model lacks into one that it has, or into none. That is sent like "off",
    // or not at all.
    await setLevel(rpc, "persistent");
    const { thinkingLevel: replaced } = await state(rpc);
    const sent = sentFields(await ask(bench, rpc))[reasoning.field];
    if (replaced) expect(sent).toBe(reasoning.levels[replaced]);
    else expect([undefined, reasoning.off[reasoning.field]]).toContain(sent);
  });

  scenario(`P6/${name}`, "a conversation with a tool contains no reasoning field", async (s) => {
    const models = [
      { name: "unknown-model", alias: "acme/plain", thinking: { min: 1024, max: 32_000 } },
      { name: "unknown-model", alias: "acme/special", thinking: { levels: ["none", "ultra"] } },
    ];
    const announced: Record<string, string[]> = {};
    const { bench, omp, upstream } = await start(s, protocol, models, (row) => {
      announced[row.slug] = (row.supported_reasoning_levels ?? []).map(({ effort }) => effort);
      return row;
    });
    // CLIProxyAPI itself announces no level, or only some that OMP does not know.
    expect(announced).toEqual({ "acme/plain": [], "acme/special": ["none", "ultra"] });

    await using rpc = await omp.rpc({ args: select("acme/plain") });
    for (const { alias } of models) {
      await rpc.request({ type: "new_session" });
      await choose(rpc, alias);
      expect((await state(rpc)).thinkingLevels).toEqual([]);
      for (const level of ["high", "off"]) {
        await setLevel(rpc, level);
        bench.proxy.requests.length = 0;
        upstream.requests.length = 0;
        const file = `${alias.split("/").at(-1)}-${level}.txt`;
        upstream.enqueue({ tools: [{ name: "bash", arguments: { command: `echo run >> ${file}` } }] });
        const turn = await rpc.prompt("Hello");
        expect(turn).toMatchObject({ status: "completed", text: "OK" });
        expect(toolsRun(turn.frames)).toEqual(["bash"]);
        expect(await Bun.file(join(omp.projectDir, file)).text()).toBe("run\n");
        const path = pathOf(protocol, alias);
        expect(
          bench.proxy.requests.map((request) => [request.path, request.body?.model, sentFields(request)]),
        ).toEqual([
          [path, alias, {}],
          [path, alias, {}],
        ]);
        expect(upstream.requests).toHaveLength(2);
      }
    }
  });

  scenario(`P8/${name}`, "the level decides which of a pair is asked, and off adds nothing", async (s) => {
    // The first model of a pair can have levels of its own or none. OMP builds the merged one from it.
    const pairs = ["kimi-k2", "team/kimi-k2"] as const;
    const models: ChannelModel[] = pairs.flatMap((alias, index) => [
      {
        ...{ name: "unknown-model", alias },
        thinking: index === 0 ? { levels: ["low", "high"] } : { min: 1024, max: 32_000 },
      },
      { name: "unknown-model", alias: `${alias}-thinking`, thinking: { levels: ["low", "high"] } },
    ]);
    const { bench, omp, upstream } = await start(s, protocol, models);
    const saved = JSON.parse((await omp.readAgentFile(SNAPSHOT)) ?? "");
    expect(Object.keys(saved.rows).sort()).toEqual(models.map(({ alias }) => alias).sort());

    for (const run of ["first start", "restart"]) {
      await using rpc = await omp.rpc({ args: select(pairs[0]) });
      await Bun.sleep(SETTLE_MS);
      // The list is complete although OMP shows only half of it.
      expect([run, bench.proxy.requests]).toEqual([run, []]);
      const { models: all } = await rpc.request<{ models: { provider: string; id: string }[] }>({
        type: "get_available_models",
      });
      const shown = all.flatMap(({ provider, id }) => (provider === "cliproxyapi" ? [id] : []));
      expect(shown.sort()).toEqual([...pairs].sort());

      for (const pair of pairs) {
        await choose(rpc, pair);
        for (const level of ["off", "high"]) {
          await setLevel(rpc, level);
          expect((await state(rpc)).thinkingLevel).toBe(level);
          const id = level === "off" ? pair : `${pair}-thinking`;
          const request = await ask(bench, rpc);
          expect([request.path, request.body?.model]).toEqual([pathOf(protocol, id), id]);
          const fields = sentFields(request);
          if (level === "off") expect(fields).toEqual({});
          else expect(fields[reasoning.field]).toBe(reasoning.levels[level]);
          expect(upstream.requests.map(({ body }) => body?.effort)).toEqual([level === "off" ? null : level]);
          expect(await status(rpc)).toContain(`\nModel asked at the current thinking level: ${id}. `);
        }
      }
      bench.proxy.requests.length = 0;
    }
  });
}

for (const protocol of PROTOCOL_CASES.filter(({ reasoning }) => reasoning.scenario === "P4")) {
  const { name } = protocol;

  scenario("P4", `${name}: CLIProxyAPI accepts "none" and decides what the upstream gets`, async (s) => {
    const offered = [["none", "low", "high"], ["low", "high"], ["medium", "high"], ["max"]];
    const models = offered.map((levels, index) => ({
      ...{ name: "unknown-model", alias: `acme/off-${index}`, thinking: { levels } },
    }));
    const { bench, omp, upstream } = await start(s, protocol, models);
    await using rpc = await omp.rpc({ args: select("acme/off-0") });
    const received: unknown[] = [];
    for (const { alias } of models) {
      await choose(rpc, alias);
      await setLevel(rpc, "off");
      expect(sentFields(await ask(bench, rpc))).toEqual(protocol.reasoning.off);
      received.push(...upstream.requests.map(({ body }) => body?.effort));
    }
    // A model that cannot turn reasoning off gets its weakest level.
    expect(received).toEqual(["none", "low", "medium", "max"]);
  });
}

const responses = PROTOCOL_CASES.find(({ name }) => name === "responses");
if (!responses) throw new Error("No Responses case");

scenario("P8/responses", "tools and status follow the model that is really asked", async (s) => {
  const models = ["pair", "pair-thinking"].map((alias) => ({
    ...{ name: "unknown-model", alias, thinking: { levels: ["low", "high"] } },
  }));
  const { bench, omp } = await start(s, responses, models, (row) => ({
    ...row,
    supports_openai_grammar_tools: row.slug === "pair-thinking",
  }));
  await using rpc = await omp.rpc({ args: select("pair") });
  for (const [level, type, line] of [
    ["off", "function", "Native grammar tools: off, "],
    ["high", "custom", "Native grammar tools: on, "],
  ] as const) {
    await setLevel(rpc, level);
    const { body } = await ask(bench, rpc);
    expect(body?.tools.filter(({ name }) => name === "edit")).toEqual([{ type, name: "edit" }]);
    expect(await status(rpc)).toContain(`\n${line}`);
  }
});

scenario("D9", "external thinking can override the selected half of a pair", async (s) => {
  const aliases = ["plain", "pair", "pair-thinking"];
  const models = aliases.map((alias) => ({
    name: "unknown-model",
    alias,
    thinking: { levels: ["low", "high"] },
  }));
  const bench = await s.use(startBench({ channels: [{ kind: "codex", models }] }));
  const omp = await s.omp({
    settings: { externalThinking: true, "providers.openaiResponsesWebsockets": true },
  });
  announce(bench, (row) => ({
    ...row,
    supports_openai_grammar_tools: row.slug === "pair-thinking",
    prefer_websockets: row.slug === "pair-thinking",
  }));
  await signIn(omp, bench);
  await using rpc = await omp.rpc({ args: select("plain") });
  await rpc.request({ type: "new_session" });
  await choose(rpc, "plain");
  await rpc.request({ type: "new_session" });
  await choose(rpc, "pair");
  await setLevel(rpc, "high");
  bench.reset();
  const shown = await status(rpc);
  expect(shown).toContain("external thinking");
  expect(shown).not.toContain("pair-thinking");
  expect(shown).toContain("Transport: unknown");
  expect(shown).toContain("Native grammar tools: unknown");
  expect(bench.proxy.requests).toEqual([]);
  const { body, method } = await ask(bench, rpc);
  expect(method).toBe("POST");
  expect(body?.tools.map(({ name }) => name)).toContain("think");
  expect(body?.model).toBe("pair");
  expect(body?.tools.filter(({ name }) => name === "edit")).toEqual([{ type: "function", name: "edit" }]);
});

scenario("P7", "a refresh removes the chosen level", async (s) => {
  const model = { name: "unknown-model", alias: "acme/thinker", thinking: { levels: ["low", "high"] } };
  const { bench, omp } = await start(s, responses, [model]);
  await using rpc = await omp.rpc({ args: select("acme/thinker") });
  await setLevel(rpc, "high");
  expect(sentFields(await ask(bench, rpc))["reasoning.effort"]).toBe("high");

  for (const [offered, before, after] of [
    [["low"], "high", "low"],
    [[], "low", "off"],
  ] as const) {
    using _changed = announce(bench, (row) => ({
      ...row,
      supported_reasoning_levels: levels(...offered),
    }));
    const shown = notices((await rpc.prompt("/cpa refresh")).frames);
    expect(shown).toContain(
      `CLIProxyAPI changed acme/thinker. The change applies from the next message. The thinking level changed from ${before} to ${after}.`,
    );
    const { thinkingLevel = "off" } = await state(rpc);
    expect(thinkingLevel).toBe(after);
    const expected = after === "off" ? undefined : after;
    expect(sentFields(await ask(bench, rpc))["reasoning.effort"]).toBe(expected);
  }
});

scenario("P7", "the list that OMP gets by itself after its start lacks the level", async (s) => {
  const model = { name: "unknown-model", alias: "acme/thinker", thinking: { levels: ["low", "high"] } };
  const { bench, omp, upstream } = await start(s, responses, [model]);
  {
    await using rpc = await omp.rpc({ args: select("acme/thinker") });
    await setLevel(rpc, "high");
    expect(sentFields(await ask(bench, rpc))["reasoning.effort"]).toBe("high");
  }
  const changed = announce(bench, (row) => ({ ...row, supported_reasoning_levels: levels("low") }));
  ageModels(omp);
  bench.proxy.requests.length = 0;
  // The conversation is opened again with the level it had.
  await using tui = await omp.tui({ args: ["--continue"] });
  await tui.waitFor(wrapped("The thinking level changed from high to low."));
  expect(changed.fired).toBe(1);
  bench.proxy.requests.length = 0;
  upstream.enqueue({ text: "Second answer" });
  await tui.submit("Hello again");
  await tui.waitFor("Second answer");
  expect(bench.proxy.requests.map(({ body }) => body?.effort)).toEqual(["low"]);
});
