import { expect } from "bun:test";
import { type BenchOptions, startBench } from "../bench/index.ts";
import type { RpcSession } from "../drivers/index.ts";
import { FIRST_WORKER_AT, SubagentTeam } from "../drivers/subagents.ts";
import { connectProbe, PROBE, probeCalls } from "../probe/driver.ts";
import { type Scenario, scenario } from "../runner/scenario.ts";

// Not a product scenario. It shows that the subagent helper really reaches worker threads, and what OMP
// hands to a provider from there.

// OMP offers its own web search only for models it recognizes by name.
const MODEL = "gpt-5.5";
const CHANNELS: BenchOptions["channels"] = [{ kind: "codex", models: [{ name: MODEL, alias: MODEL }] }];

async function start(s: Scenario, count: number) {
  const bench = await s.use(
    startBench({
      channels: CHANNELS,
      probe: ({ body }, labels) => ({
        tools: labels.of("tools", JSON.stringify((body as { tools?: unknown } | undefined)?.tools ?? null)),
      }),
    }),
  );
  // OMP otherwise asks search services that need no key first, and those are out of reach here.
  const omp = await s.omp({ extension: PROBE, settings: { "providers.webKeyless": false } });
  await connectProbe(omp, { root: bench.proxy.url("team"), key: bench.keys.primary, models: [MODEL] });
  const team = await SubagentTeam.install(omp, { count, tools: ["read", "edit", "web_search"] });
  const rpc: RpcSession = await omp.rpc({ args: ["--model", `cliproxyapi/${MODEL}`] });
  return { bench, omp, team, rpc };
}

const search = { tools: [{ name: "web_search", arguments: { query: "probe" } }] };

scenario("SUBAGENTS", "requests from worker threads reach the hooks complete", async (s) => {
  const { bench, omp, team, rpc } = await start(s, FIRST_WORKER_AT);
  bench.upstreams.codex.respond(
    (call) => team.reply(call, (_name, turn) => (turn === 1 ? search : { text: "done" })) ?? {},
  );
  expect((await rpc.prompt(team.prompt, { timeout: 90_000 })).status).toBe("completed");

  const placements = await team.placements();
  expect(new Set(placements.map(({ thread }) => thread))).toEqual(new Set(["main", "worker"]));

  const calls = await probeCalls(omp);
  const reference = calls.find(({ sessionId }) => sessionId === placements[0]?.sessionId);
  expect(reference?.tools).toEqual(expect.arrayContaining(["read", "edit", "web_search"]));
  expect(reference?.grammarTools).toContain("edit");

  for (const { sessionId, thread } of placements) {
    const own = calls.filter((call) => call.sessionId === sessionId);
    const received = { mainThread: true, fullKey: true, sent: true, signal: true };
    const streamed = {
      ...received,
      at: "stream" as const,
      // The difference that matters: without this state there is no session to keep a WebSocket for.
      sessionState: thread === "main",
      tools: reference?.tools,
      grammarTools: reference?.grammarTools,
      toolsDigest: reference?.toolsDigest,
    };
    expect(own).toEqual([
      { ...streamed, sessionId },
      { ...received, at: "search" as const, sessionId },
      { ...streamed, sessionId },
    ]);
  }

  // The receiver confirms it: one key, and one tool list for all subagents.
  const { requests } = bench.proxy;
  expect(new Set(requests.map(({ keys }) => keys.authorization))).toEqual(new Set(["primary"]));
  const inference = requests.filter(({ method }) => method === "POST");
  const searches = inference.filter(({ body }) => body?.tools[0]?.type === "web_search");
  expect(searches).toHaveLength(team.names.length);
  const turns = inference.filter(({ body }) => body?.tools.some(({ name }) => name === "edit"));
  const byTools = Map.groupBy(turns, ({ probe }) => probe.tools);
  // Two requests of the main model, two of each subagent.
  expect([...byTools.values()].map((group) => group.length).sort((a, b) => a - b)).toEqual([
    2,
    2 * team.names.length,
  ]);
});

scenario("SUBAGENTS", "cancelling interrupts requests from worker threads", async (s) => {
  // The ninth and tenth both run in the worker thread: one waits for an answer, the other for a search.
  const { bench, omp, team, rpc } = await start(s, FIRST_WORKER_AT + 1);
  const never = new Promise(() => {});
  const searching = new Set(team.names.filter((_, index) => index % 2 === 1));
  bench.upstreams.codex.respond(
    (call) =>
      team.reply(call, (name) =>
        searching.has(name) ? search : { text: "unfinished", stall: { after: "first-text", until: never } },
      ) ?? (call.body.tools?.[0]?.type === "web_search" ? { delay: never } : {}),
  );
  const turn = rpc.prompt(team.prompt, { timeout: 90_000 });
  const waiting = () =>
    bench.upstreams.codex.requests.filter(
      ({ outcome, faults, body }) =>
        outcome === "pending" &&
        (faults.includes("stall:first-text") || body?.tools[0]?.type === "web_search"),
    );
  while (waiting().length < team.names.length) await Bun.sleep(50);
  const interrupted = new Set(waiting().map(({ id }) => id));
  await rpc.request({ type: "abort" });
  expect((await turn).status).toBe("aborted");

  const placements = await team.placements();
  const onWorker = placements.filter(({ thread }) => thread === "worker").map(({ name }) => name);
  expect(new Set(onWorker.map((name) => searching.has(name)))).toEqual(new Set([true, false]));

  const calls = await probeCalls(omp);
  for (const { name, sessionId } of placements) {
    const at = searching.has(name) ? "search-aborted" : "stream-aborted";
    expect(calls).toContainEqual(expect.objectContaining({ at, sessionId, mainThread: true }));
  }
  // The connections are really gone, and nothing was sent again.
  const { requests } = bench.upstreams.codex;
  while (requests.some(({ outcome }) => outcome === "pending")) await Bun.sleep(50);
  expect(requests.filter(({ id }) => interrupted.has(id)).map(({ outcome }) => outcome)).toEqual(
    team.names.map(() => "caller-closed"),
  );
  expect(requests).toHaveLength(1 + team.names.length + searching.size);
});
