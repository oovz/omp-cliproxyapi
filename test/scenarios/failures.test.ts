import { expect } from "bun:test";
import { join } from "node:path";
import { type Bench, startBench } from "../bench/index.ts";
import type { Injection } from "../bench/proxy.ts";
import type { OmpProfile, RpcSession, RpcTurn } from "../drivers/index.ts";
import { type Scenario, scenario } from "../runner/scenario.ts";
import { activeLogins, CONFIG, notices, signIn, wrapped } from "./support.ts";

/** Served by the Codex upstream, over Responses. */
const CODER = "acme/coder";
/** Served by the Chat upstream, over Chat Completions while routing by owner is on. */
const WRITER = "acme/writer";
const OTHER_KEY = "sk-other-provider";
/** OMP starts work of its own after a reply. Whatever it sends would arrive within this time. */
const SETTLE_MS = 1_500;

const REASON = "Reason from upstream";
const KEY_NOTICE = "CLIProxyAPI rejected the API key. Run /cpa key to enter another one.";
const answer = (status: number, message = REASON) => ({
  status,
  body: { error: { message, type: "mock_error", code: "mock" } },
});

/** Finds in a request what the user, the model and a tool said. */
const CONVERSATION = { asked: "The first question", tool: "Text of the note" };
const conversation = (body: unknown) => {
  const sent = JSON.stringify(body) ?? "";
  return { asked: sent.includes(CONVERSATION.asked), tool: sent.includes(CONVERSATION.tool) };
};

/**
 * A signed-in profile that also has two ordinary providers, which OMP reaches without the extension.
 * `ordinary` is the same CLIProxyAPI with another key and shows what OMP does by itself. `other` is another
 * service with a key of its own.
 */
async function start(s: Scenario, settings: Record<string, unknown> = {}) {
  const bench = await s.use(startBench({ probe: ({ body }) => conversation(body) }));
  bench.labels.name(OTHER_KEY, "other");
  const omp = await s.omp({ settings });
  const models = (...ids: string[]) => ids.map((id) => ({ id, reasoning: false }));
  const providers = {
    ordinary: {
      ...{ baseUrl: `${bench.proxy.url("main")}/v1`, api: "openai-responses", apiKey: bench.keys.secondary },
      models: models(CODER, WRITER),
    },
    other: {
      ...{ baseUrl: bench.upstreams.chat.url, api: "openai-completions", apiKey: OTHER_KEY },
      models: models("model"),
    },
  };
  await omp.writeAgentFile("models.yml", JSON.stringify({ providers }));
  await omp.writeAgentFile(CONFIG, JSON.stringify({ routeByModelFamily: true }));
  await signIn(omp, bench);
  bench.reset();
  return { bench, omp };
}

const PROVIDERS = [
  { provider: "ordinary", key: "secondary" },
  { provider: "cliproxyapi", key: "primary" },
] as const;

const talk = (omp: OmpProfile, provider: string, model = CODER) =>
  omp.rpc({ args: ["--model", `${provider}/${model}`] });
const choose = (rpc: RpcSession, provider: string, modelId: string) =>
  rpc.request({ type: "set_model", provider, modelId });

/** Every message OMP sent, at whichever service it arrived, as `<key> <model>` in order. */
const asked = ({ proxy, upstreams }: Bench) =>
  [...proxy.requests, ...upstreams.chat.requests.filter(({ keys }) => keys.authorization === "other")]
    .filter(({ method }) => method === "POST")
    .sort((a, b) => a.id - b.id)
    .map(({ keys, body }) => `${Object.values(keys).join("+")} ${body?.model}`);

/** The answer of CLIProxyAPI itself to a key that it does not accept, given to every message. */
async function rejectKey(bench: Bench, limits: Pick<Injection, "times"> = {}) {
  const response = await fetch(`${bench.cpa.url}/v1/responses`, {
    ...{ method: "POST", body: "{}", headers: { authorization: `Bearer ${bench.keys.rejected}` } },
  });
  expect(response.status).toBe(401);
  const respond = { status: response.status, body: await response.text() };
  return bench.proxy.inject({ method: "POST", respond, ...limits });
}

const events = ({ frames }: RpcTurn, type: string) => frames.filter((frame) => frame.type === type);

scenario("B2", "CLIProxyAPI rejects the key", async (s) => {
  const { bench, omp } = await start(s);
  await using rpc = await talk(omp, "cliproxyapi");
  const rejected = await rejectKey(bench);
  for (const model of [CODER, WRITER]) {
    bench.proxy.requests.length = 0;
    await choose(rpc, "cliproxyapi", model);
    const turn = await rpc.prompt("Hello");
    expect(turn).toMatchObject({ status: "error", error: expect.stringContaining("Invalid API key") });
    expect(notices(turn.frames)).toEqual([KEY_NOTICE]);
    await Bun.sleep(SETTLE_MS);
    expect(asked(bench)).toEqual([`primary ${model}`]);
  }
  expect(rejected.fired).toBe(2);

  await choose(rpc, "other", "model");
  expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
  expect(asked(bench).at(-1)).toBe("other model");

  // OMP still has the login, so everything works again as soon as CLIProxyAPI accepts the key.
  expect(activeLogins(omp)).toMatchObject([{ key: bench.keys.primary }]);
  rejected[Symbol.dispose]();
  for (const model of [CODER, WRITER]) {
    await choose(rpc, "cliproxyapi", model);
    expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
  }
});

scenario("B2", "an upstream refuses", async (s) => {
  const { bench, omp } = await start(s);
  await using rpc = await talk(omp, "cliproxyapi");
  for (const [model, kind, otherModel] of [
    [CODER, "codex", WRITER],
    [WRITER, "chat", CODER],
  ] as const) {
    for (const [status, message] of [
      [401, REASON],
      // Says the same as CLIProxyAPI does, but about the key that CLIProxyAPI uses there.
      [401, "Invalid API key"],
      [403, REASON],
    ] as const) {
      bench.reset();
      bench.upstreams[kind].enqueue(answer(status, message));
      await choose(rpc, "cliproxyapi", model);
      const turn = await rpc.prompt("Hello");
      expect(turn.status).toBe("error");
      expect(turn.error).toStartWith(`${status} ${message}`);
      expect(turn.error).not.toContain("/login");
      expect(notices(turn.frames)).toEqual([]);
      await Bun.sleep(SETTLE_MS);
      expect(asked(bench)).toEqual([`primary ${model}`]);
      expect(bench.upstreams[kind].requests).toMatchObject([{ faults: [`status:${status}`] }]);

      await choose(rpc, "cliproxyapi", otherModel);
      expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
    }
  }
});

scenario("B2", "what the user sees in the interface", async (s) => {
  const { bench, omp } = await start(s);
  await using tui = await omp.tui({ args: ["--model", `cliproxyapi/${CODER}`] });
  bench.upstreams.codex.enqueue(answer(403));
  await tui.submit("Hello");
  await tui.waitFor(wrapped(`403 ${REASON}`));
  await Bun.sleep(SETTLE_MS);
  expect(tui.everShown("rejected the API key")).toBe(false);

  const rejected = await rejectKey(bench);
  await tui.submit("Hello again");
  await tui.waitFor(wrapped(KEY_NOTICE));
  await tui.waitFor(wrapped("401 Invalid API key"));
  expect(rejected.fired).toBe(1);
});

/** Settings of the user, chosen so that the waits differ from all of OMP's defaults. */
const RETRY = { "retry.maxRetries": 2, "retry.baseDelayMs": 200 };
/**
 * For ordinary providers OMP's adapter also repeats a request, five times. The extension turns that off, because
 * the first request may have been charged. OMP's session repeats the message for every provider.
 */
const REQUESTS_PER_ATTEMPT = { ordinary: 6, cliproxyapi: 1 };

const BUSY: [name: string, status: number, headers: Record<string, string>, waits: number[]][] = [
  // The wait of the service is longer than that of OMP and applies.
  ["a rate limit that says how long to wait", 429, { "retry-after": "1" }, [1_000, 1_000]],
  // Without one OMP doubles its own wait each time and shortens it by up to a quarter at random.
  ["an unavailable service", 503, {}, [200, 400]],
  ["an overloaded service", 529, {}, [200, 400]],
];
for (const [name, status, headers, waits] of BUSY) {
  const hint = status === 429 ? "retry-after-ms=1000" : "";

  scenario("B3", `${name}, with retries`, async (s) => {
    const { bench, omp } = await start(s, RETRY);
    bench.upstreams.codex.respond(() => ({ ...answer(status), headers }));
    const run = async ({ provider, key }: (typeof PROVIDERS)[number]) => {
      await using rpc = await talk(omp, provider);
      const turn = await rpc.prompt("Hello", { timeout: 90_000 });
      expect(turn).toMatchObject({ status: "error", error: expect.stringContaining(`${status} ${REASON}`) });
      expect(turn.error).toContain(hint);
      expect(notices(turn.frames)).toEqual([]);
      await Bun.sleep(SETTLE_MS);

      const retries = events(turn, "auto_retry_start");
      expect(retries).toMatchObject([
        { attempt: 1, maxAttempts: 2 },
        { attempt: 2, maxAttempts: 2 },
      ]);
      const requests = bench.proxy.requests.filter(({ keys }) => keys.authorization === key);
      const perAttempt = REQUESTS_PER_ATTEMPT[provider];
      expect(requests.map(({ client }) => client.status)).toEqual(Array(3 * perAttempt).fill(status));
      for (const [index, wait] of waits.entries()) {
        const delay = Number(retries[index]?.delayMs);
        expect(delay).toBeLessThanOrEqual(wait);
        expect(delay).toBeGreaterThanOrEqual(hint ? wait : wait * 0.75);
        const next = (index + 1) * perAttempt;
        const gap = (requests[next]?.at ?? 0) - (requests[next - 1]?.at ?? 0);
        // Both times are rounded to milliseconds.
        expect(gap).toBeGreaterThanOrEqual(delay - 1);
      }
      return [turn.error, retries.map(({ errorMessage, errorId }) => ({ errorMessage, errorId }))];
    };
    const [ordinary, extension] = await Promise.all(PROVIDERS.map(run));
    expect(extension).toEqual(ordinary);
  });

  scenario("B3", `${name}, without retries`, async (s) => {
    const { bench, omp } = await start(s, { ...RETRY, "retry.enabled": false });
    bench.upstreams.codex.respond(() => ({ ...answer(status), headers }));
    await using rpc = await talk(omp, "cliproxyapi");
    const turn = await rpc.prompt("Hello");
    expect(turn).toMatchObject({ status: "error", error: expect.stringContaining(`${status} ${REASON}`) });
    expect(turn.error).toContain(hint);
    expect(events(turn, "auto_retry_start")).toEqual([]);
    await Bun.sleep(SETTLE_MS);
    expect(asked(bench)).toEqual([`primary ${CODER}`]);
    expect(bench.upstreams.codex.requests).toMatchObject([{ faults: [`status:${status}`] }]);
  });
}

scenario("B3", "a longer wait than the user allows", async (s) => {
  const { bench, omp } = await start(s, { ...RETRY, "retry.maxDelayMs": 5_000 });
  for (const { provider, key } of PROVIDERS) {
    bench.reset();
    bench.upstreams.codex.respond(() => ({ ...answer(429), headers: { "retry-after": "600" } }));
    await using rpc = await talk(omp, provider);
    const turn = await rpc.prompt("Hello");
    expect(turn).toMatchObject({ status: "error", error: expect.stringContaining("retry-after-ms=600000") });
    expect(events(turn, "auto_retry_start")).toEqual([]);
    expect(events(turn, "auto_retry_end")).toMatchObject([
      { finalError: expect.stringContaining("600000ms wait, exceeds retry.maxDelayMs (5000ms)") },
    ]);
    await Bun.sleep(SETTLE_MS);
    expect(asked(bench)).toEqual([`${key} ${CODER}`]);
  }
});

for (const [name, fallback, second] of [
  ["a fallback model of the same provider", (provider: string) => `${provider}/${WRITER}`, WRITER],
  ["a fallback model of another provider", () => "other/model", undefined],
] as const) {
  scenario("B6", name, async (s) => {
    const chain = ({ provider }: (typeof PROVIDERS)[number]) => [
      `${provider}/${CODER}`,
      [fallback(provider)],
    ];
    const { bench, omp } = await start(s, {
      ...RETRY,
      "retry.maxDelayMs": 5_000,
      "retry.fallbackChains": Object.fromEntries(PROVIDERS.map(chain)),
    });
    // Longer than the user allows, so OMP's adapter does not repeat the request for ordinary providers either.
    const headers = { "retry-after": "90" };
    const refuse = (status: number) => () =>
      bench.proxy.inject({ method: "POST", times: 1, headers, respond: answer(status) });
    const faults = [
      // An ordinary error comes first and shows that the chain works at all.
      ["an ordinary error", refuse(503)],
      ["a rate limit", refuse(429)],
      ["a key that CLIProxyAPI rejects", () => rejectKey(bench, { times: 1 })],
      ["an upstream 401", refuse(401)],
      ["an upstream 403", refuse(403)],
    ] as const;

    for (const [fault, inject] of faults) {
      const seen: unknown[] = [];
      for (const { provider, key } of PROVIDERS) {
        bench.reset();
        const injected = await inject();
        await using rpc = await talk(omp, provider);
        const turn = await rpc.prompt("Hello");
        await Bun.sleep(SETTLE_MS);
        const expected = [`${key} ${CODER}`, second ? `${key} ${second}` : "other model"];
        expect([fault, provider, injected.fired, asked(bench)]).toEqual([fault, provider, 1, expected]);
        expect(turn).toMatchObject({ status: "completed", text: "OK" });
        // The user learns why the first model did not answer, although the conversation goes on.
        const told = provider === "cliproxyapi" && inject === faults[2][1] ? [KEY_NOTICE] : [];
        expect(notices(turn.frames)).toEqual(told);
        seen.push({
          reasons: events(turn, "retry_fallback_applied").map(({ reason }) => reason),
          retries: events(turn, "auto_retry_start").map(({ attempt, delayMs }) => ({ attempt, delayMs })),
        });
      }
      expect(seen[0]).toMatchObject({ reasons: [expect.any(String)], retries: [{ delayMs: 0 }] });
      expect([fault, seen[1]]).toEqual([fault, seen[0]]);
    }

    for (const { provider, key } of PROVIDERS) {
      bench.reset();
      await using rpc = await talk(omp, provider);
      bench.upstreams.codex.enqueue({ stall: { after: "headers", until: new Promise(() => {}) } });
      const cancelled = rpc.prompt("Hello");
      while (bench.upstreams.codex.requests[0]?.faults.length !== 1) await Bun.sleep(20);
      await rpc.request({ type: "abort" });
      expect((await cancelled).status).toBe("aborted");
      await Bun.sleep(SETTLE_MS);
      expect(asked(bench)).toEqual([`${key} ${CODER}`]);

      // Control: the chain of this session does take over after an error.
      refuse(503)();
      expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
      expect(asked(bench)).toHaveLength(3);
    }
  });
}

scenario("B6", "every model of the chain has the rejected key", async (s) => {
  const { bench, omp } = await start(s, {
    "retry.fallbackChains": { [`cliproxyapi/${CODER}`]: [`cliproxyapi/${WRITER}`] },
  });
  const rejected = await rejectKey(bench);
  await using rpc = await talk(omp, "cliproxyapi");
  const turn = await rpc.prompt("Hello");
  expect(turn).toMatchObject({ status: "error", error: expect.stringContaining("Invalid API key") });
  expect(notices(turn.frames)).toContain(KEY_NOTICE);
  await Bun.sleep(SETTLE_MS);
  expect(rejected.fired).toBe(2);
  expect(asked(bench)).toEqual([`primary ${CODER}`, `primary ${WRITER}`]);
});

scenario("B6", "the other provider gets the conversation, and each provider only its own key", async (s) => {
  const { bench, omp } = await start(s, {
    "retry.fallbackChains": {
      [`cliproxyapi/${CODER}`]: ["other/model"],
      "other/model": [`cliproxyapi/${WRITER}`],
    },
  });
  await Bun.write(join(omp.projectDir, "note.txt"), CONVERSATION.tool);
  {
    await using rpc = await talk(omp, "cliproxyapi");
    bench.upstreams.codex.enqueue(
      { tools: [{ name: "read", arguments: { path: "note.txt" } }] },
      answer(403),
    );
    const turn = await rpc.prompt(CONVERSATION.asked);
    expect(turn).toMatchObject({ status: "completed", text: "OK" });
    expect(events(turn, "tool_execution_start")).toMatchObject([{ toolName: "read" }]);
    await Bun.sleep(SETTLE_MS);
    expect(asked(bench)).toEqual([`primary ${CODER}`, `primary ${CODER}`, "other model"]);
    const received = bench.upstreams.chat.requests.filter(({ method }) => method === "POST");
    expect(received).toMatchObject([
      {
        probe: { asked: true, tool: true },
        body: { turns: expect.arrayContaining([expect.objectContaining({ kind: "tool_result" })]) },
      },
    ]);
  }

  bench.reset();
  await using rpc = await talk(omp, "other", "model");
  bench.upstreams.chat.enqueue(answer(403));
  expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
  await Bun.sleep(SETTLE_MS);
  expect(asked(bench)).toEqual(["other model", `primary ${WRITER}`]);
});
