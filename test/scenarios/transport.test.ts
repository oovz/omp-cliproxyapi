import { expect } from "bun:test";
import { type Bench, startBench } from "../bench/index.ts";
import type { Injection } from "../bench/proxy.ts";
import type { RpcSession } from "../drivers/index.ts";
import { type Scenario, scenario } from "../runner/scenario.ts";
import { notices, signIn, wrapped } from "./support.ts";

/** The real CLIProxyAPI announces WebSockets for the first of these models and not for the second. */
const ANNOUNCED = "acme/coder";
const UNANNOUNCED = "acme/writer";
const PATH = "/v1/responses";
const SETTING = "providers.openaiResponsesWebsockets";
/** OMP decides after a turn whether to send anything else. It would arrive within this time. */
const SETTLE_MS = 1_500;

const use = (model: string) => ({ args: ["--model", `cliproxyapi/${model}`] });

/** Everything that asked a model for something, in order. */
const attempts = (bench: Bench) =>
  bench.proxy.requests
    .filter(({ upgrade, method }) => upgrade || method === "POST")
    .map(({ upgrade, client }) => `${upgrade ? "handshake" : "request"} ${client.status}`);

async function start(s: Scenario, websockets: boolean, modelOverrides?: object) {
  const bench = await s.use(startBench());
  const omp = await s.omp({ settings: { [SETTING]: websockets, "retry.enabled": false } });
  if (modelOverrides) {
    await omp.writeAgentFile(
      "models.yml",
      JSON.stringify({ providers: { cliproxyapi: { modelOverrides } } }),
    );
  }
  await signIn(omp, bench);
  bench.reset();
  return { bench, omp };
}

/** The line about the transport in `/cpa status`, which must not send anything. */
async function transport(bench: Bench, rpc: RpcSession) {
  const before = bench.proxy.requests.length;
  const [status = ""] = notices((await rpc.prompt("/cpa status")).frames);
  expect(bench.proxy.requests).toHaveLength(before);
  return status.split("\n").find((line) => line.startsWith("Transport: "));
}

scenario("W2", "every condition holds", async (s) => {
  const { bench, omp } = await start(s, true);
  await using rpc = await omp.rpc(use(ANNOUNCED));
  expect(await transport(bench, rpc)).toStartWith("Transport: WebSocket is allowed.");
  bench.upstreams.codex.enqueue({ text: "One" }, { text: "Two" });
  expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "One" });
  expect(await rpc.prompt("Hello again")).toMatchObject({ status: "completed", text: "Two" });
  await Bun.sleep(SETTLE_MS);

  // Both messages went over the same WebSocket.
  expect(attempts(bench)).toEqual(["handshake 101"]);
  const message = { type: "response.create", body: { model: ANNOUNCED } };
  expect(bench.proxy.requests).toMatchObject([
    {
      ...{ path: PATH, keys: { authorization: "primary" } },
      messages: { sent: [message, message], received: { "response.completed": 2 } },
    },
  ]);
  expect(bench.upstreams.codex.requests).toHaveLength(2);
});

const SETTING_OFF =
  '"OpenAI Responses WebSockets" is off in OMP. To turn it on, open /settings and choose Providers. It also affects other providers';
const MODEL_OFF = '"modelOverrides" in the OMP model settings turns WebSockets off for this model';

for (const [name, websockets, model, reason, overrides] of [
  ["the setting of OMP is off", false, ANNOUNCED, SETTING_OFF],
  [
    ...([
      "the setting is off, whatever the user prefers for the model",
      false,
      ANNOUNCED,
      SETTING_OFF,
    ] as const),
    { [ANNOUNCED]: { preferWebsockets: true } },
  ],
  [
    ...(["the user turned it off for all models", true, ANNOUNCED, MODEL_OFF] as const),
    { "*": { preferWebsockets: false } },
  ],
  [
    ...(["the model list does not announce it", true, UNANNOUNCED] as const),
    "CLIProxyAPI does not announce WebSockets for this model",
  ],
] as const) {
  scenario("W2", name, async (s) => {
    const { bench, omp } = await start(s, websockets, overrides);
    await using rpc = await omp.rpc(use(model));
    expect(await transport(bench, rpc)).toBe(`Transport: SSE, because ${reason}`);
    expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
    await Bun.sleep(SETTLE_MS);
    expect(attempts(bench)).toEqual(["request 200"]);
  });
}

const FAULTS: [name: string, fault: Injection, status: number | null, advice?: string][] = [
  ["HTTP 401", { respond: { status: 401 } }, 401, "Run /cpa key"],
  ["HTTP 403", { respond: { status: 403 } }, 403, "Check the permissions of the key"],
  ["HTTP 404", { respond: { status: 404 } }, 404],
  ["HTTP 405", { respond: { status: 405 } }, 405],
  ["HTTP 426", { respond: { status: 426 } }, 426],
  ["HTTP 501", { respond: { status: 501 } }, 501],
  ["a dropped connection", { cut: "before-headers" }, null],
];

for (const [name, fault, status, advice] of FAULTS) {
  scenario("W3", name, async (s) => {
    const { bench, omp } = await start(s, true);
    const injected = bench.proxy.inject({ upgrade: true, path: PATH, ...fault });
    await using rpc = await omp.rpc(use(ANNOUNCED));
    const turn = await rpc.prompt("Hello");
    await Bun.sleep(SETTLE_MS);
    expect(injected.fired).toBe(1);
    const handshake = `handshake ${status}`;
    if (advice) {
      expect(turn).toMatchObject({ status: "error", error: expect.stringContaining(`HTTP ${status}`) });
      expect(notices(turn.frames)).toEqual([expect.stringContaining(advice)]);
      expect(attempts(bench)).toEqual([handshake]);
      expect(bench.upstreams.codex.requests).toEqual([]);
    } else {
      expect(turn).toMatchObject({ status: "completed", text: "OK" });
      expect(notices(turn.frames)).toEqual([]);
      expect(attempts(bench)).toEqual([handshake, "request 200"]);
      expect(bench.proxy.requests).toMatchObject([{ path: PATH }, { path: PATH }]);
      expect(bench.upstreams.codex.requests).toHaveLength(1);
    }
  });
}

scenario("W3", "after HTTP 403 the user turns the setting off and goes on", async (s) => {
  const { bench, omp } = await start(s, true);
  bench.proxy.inject({ upgrade: true, respond: { status: 403 } });
  const tui = await omp.tui(use(ANNOUNCED));
  await tui.submit("Hello");
  await tui.waitFor(wrapped('turn off "OpenAI Responses WebSockets" in the OMP settings'));
  await Bun.sleep(SETTLE_MS);
  expect(attempts(bench)).toEqual(["handshake 403"]);

  await tui.submit("/settings");
  await tui.waitFor("Type to search");
  tui.type("OpenAI Responses WebSockets");
  // OMP selects another setting that also matches.
  await tui.waitFor("2 matches");
  tui.press("up");
  await tui.waitFor(/❯ OpenAI Responses WebSockets\s+true/);
  tui.press("enter");
  await tui.waitFor(/❯ OpenAI Responses WebSockets\s+false/);
  tui.press("escape");
  await tui.waitFor("Type to search");
  tui.press("escape");
  await tui.waitUntilGone("Type to search");

  bench.upstreams.codex.enqueue({ text: "Over SSE" });
  await tui.submit("Hello again");
  await tui.waitFor("Over SSE");
  await Bun.sleep(SETTLE_MS);
  expect(attempts(bench)).toEqual(["handshake 403", "request 200"]);
});
