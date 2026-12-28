import { expect } from "bun:test";
import { type Bench, startBench } from "../bench/index.ts";
import { ENHANCED_CATALOG } from "../bench/proxy.ts";
import { type Scenario, scenario } from "../runner/scenario.ts";
import { PROTOCOL_CASES, type ProtocolCase, pathOf } from "./protocol-cases.ts";
import { CONFIG, signIn } from "./support.ts";

/** OMP starts work of its own after a reply. Whatever it sends would arrive within this time. */
const SETTLE_MS = 1_500;

async function start(s: Scenario, { channel, model, owners }: ProtocolCase, settings = {}) {
  const bench = await s.use(startBench({ channels: [channel] }));
  const omp = await s.omp({ settings });
  await omp.writeAgentFile(CONFIG, JSON.stringify({ routeByModelFamily: owners.length > 0 }));
  return { bench, omp, args: ["--model", `cliproxyapi/${model}`] };
}

const posts = (bench: Bench) => bench.proxy.requests.filter(({ method }) => method === "POST");

for (const protocol of PROTOCOL_CASES) {
  const { name, channel, model } = protocol;
  const path = pathOf(protocol, model);
  const upstream = (bench: Bench) => bench.upstreams[channel.kind];

  // A tool call is on its way in every reply that breaks off, so OMP has something it must not run.
  const call = { tools: [{ name: "bash", arguments: { command: "echo run" } }] };
  for (const [fault, cut] of [
    ["the connection drops before the reply", "before-headers"],
    ["the connection drops after the response headers", "after-headers"],
  ] as const) {
    scenario(`B4/${name}`, fault, async (s) => {
      const { bench, omp, args } = await start(s, protocol, { "retry.enabled": false });
      await signIn(omp, bench);
      bench.reset();
      await using rpc = await omp.rpc({ args });
      upstream(bench).enqueue(call);
      const injected = bench.proxy.inject({ method: "POST", path, cut });
      const { status, error, frames } = await rpc.prompt("Hello");
      expect(injected.fired).toBe(1);
      // The upstream did the work and was asked once: sending again would have charged for it twice.
      expect(upstream(bench).requests).toMatchObject([{ status: 200, faults: [] }]);
      expect(status).toBe("error");
      expect(error).toContain("The socket connection was closed unexpectedly");

      await Bun.sleep(SETTLE_MS);
      expect(posts(bench)).toMatchObject([{ path, client: { outcome: "cut" } }]);
      expect(frames.filter(({ type }) => type.startsWith("tool_execution"))).toEqual([]);

      // Control: the same call does run when it arrives.
      injected[Symbol.dispose]();
      upstream(bench).enqueue(call);
      const complete = await rpc.prompt("Hello");
      expect(complete).toMatchObject({ status: "completed", text: "OK" });
      expect(complete.frames.filter(({ type }) => type === "tool_execution_start")).toHaveLength(1);
    });
  }

  scenario(`B4/${name}`, "the upstream breaks off after some text", async (s) => {
    const { bench, omp, args } = await start(s, protocol, { "retry.enabled": false });
    await signIn(omp, bench);
    bench.reset();
    await using rpc = await omp.rpc({ args });
    upstream(bench).enqueue({ text: "Half of it", ...call, cut: "text" });
    const { status, error, frames } = await rpc.prompt("Hello");
    expect(upstream(bench).requests).toMatchObject([{ faults: ["cut:text"] }]);
    expect(status).toBe("error");
    expect(error).toBeTruthy();
    await Bun.sleep(SETTLE_MS);
    expect(posts(bench)).toHaveLength(1);
    expect(frames.filter(({ type }) => type.startsWith("tool_execution"))).toEqual([]);
  });

  scenario(`B4/${name}`, "an empty reply is only asked for again by OMP's session", async (s) => {
    const { bench, omp, args } = await start(s, protocol, { "retry.enabled": false });
    await signIn(omp, bench);
    bench.reset();
    await using rpc = await omp.rpc({ args });
    upstream(bench).respond(() => ({ text: "" }));
    const { frames } = await rpc.prompt("Hello");
    await Bun.sleep(SETTLE_MS);
    // OMP starts a message for every reply it asks for, so there is one request for each.
    const dispatched = frames.filter(
      ({ type, message }) => type === "message_start" && (message as { role: string }).role === "assistant",
    ).length;
    console.log(`B4/${name}: ${dispatched} dispatches for an empty reply, ${posts(bench).length} requests`);
    expect(dispatched).toBeGreaterThan(0);
    expect(posts(bench)).toHaveLength(dispatched);
    expect(upstream(bench).requests).toHaveLength(dispatched);
  });

  for (const [levels, offered] of [
    ["reasoning levels", [{ effort: "low" }, { effort: "high" }]],
    ["no reasoning levels", []],
  ] as const) {
    scenario(`B8/${name}`, `a new profile and a model with ${levels}`, async (s) => {
      const { bench, omp, args } = await start(s, protocol);
      const rewritten = bench.proxy.inject({
        path: ENHANCED_CATALOG,
        rewrite: (body) => ({
          models: body.models.map((model: object) => ({ ...model, supported_reasoning_levels: offered })),
        }),
      });
      await signIn(omp, bench);
      expect(rewritten.fired).toBe(1);
      bench.proxy.requests.length = 0;

      const tui = await omp.tui({ args });
      await Bun.sleep(SETTLE_MS);
      expect(bench.proxy.requests).toEqual([]);
      await tui.submit("Hello");
      await tui.waitFor("OK");
      await Bun.sleep(SETTLE_MS);
      expect(bench.proxy.requests).toMatchObject([
        { method: "POST", path, body: { effort: offered.length > 0 ? expect.any(String) : null } },
      ]);
    });
  }
}
