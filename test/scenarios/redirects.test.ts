import { expect } from "bun:test";
import { type Bench, type BenchOptions, startBench } from "../bench/index.ts";
import { ENHANCED_CATALOG, OWNERSHIP_CATALOG } from "../bench/proxy.ts";
import type { OmpProfile } from "../drivers/index.ts";
import { type Scenario, scenario } from "../runner/scenario.ts";
import { PROTOCOL_CASES, pathOf } from "./protocol-cases.ts";
import { modelOf, ONLY_CONFIGURED, PAGE, result, SEARCH_CHANNELS, SEARCHES, searchOnce } from "./searches.ts";
import { attempts, CONFIG, command, notices, ompLogin, signIn, WEBSOCKETS } from "./support.ts";

// No redirect is followed, whatever was asked and wherever it points. Each destination would answer, so a
// follower would show up there.

/** OMP decides after a turn whether to send anything else. It would arrive within this time. */
const SETTLE_MS = 1_500;

/** The service is below `/team`, so the rest of its port is another mount point. */
const PORTS = [
  { name: "main", mount: "/team" },
  { name: "other", mount: "" },
];

/** Every combination of a status and a place outside the service. */
const redirects = (bench: Bench) =>
  [
    `${bench.proxy.url("other")}/v1/moved`,
    new URL("/elsewhere/v1/moved", bench.proxy.url("main")).href,
  ].flatMap((to) => [307, 308].map((status) => ({ status: status as 307 | 308, to })));

async function start(s: Scenario, options: BenchOptions, settings = {}, routeByModelFamily = true) {
  const bench = await s.use(startBench({ ...options, ports: PORTS }));
  const omp = await s.omp({ settings });
  await omp.writeAgentFile(CONFIG, JSON.stringify({ routeByModelFamily }));
  return { bench, omp };
}

const use = (omp: OmpProfile, model: string) => omp.rpc({ args: ["--model", model] });

/** Paths below the service that were asked. Fails if anything arrived elsewhere, with or without a key. */
function asked(bench: Bench): string[] {
  const { requests } = bench.proxy;
  expect(requests.filter(({ port, mounted }) => port !== "main" || !mounted)).toEqual([]);
  return requests.map(({ path }) => path).sort();
}

/** Control: whoever follows the redirect of this path arrives at its destination. */
async function expectFollowable(bench: Bench, path: string) {
  await (await fetch(bench.proxy.url("main") + path, { method: "POST", body: "{}" })).text();
  expect(bench.proxy.requests.at(-1)?.path).toEndWith("/v1/moved");
}

const LISTS = [
  { name: "the model list", path: ENHANCED_CATALOG },
  { name: "the list of owners", path: OWNERSHIP_CATALOG },
];
const BOTH = ["/team/v1/models", "/team/v1/models?client_version=pi"];

scenario("B1", "the check of a connection", async (s) => {
  const { bench, omp } = await start(s, {});
  const before = await omp.readAgentFile(CONFIG);
  for (const { path } of LISTS) {
    for (const redirect of redirects(bench)) {
      bench.reset();
      const redirected = bench.proxy.inject({ path, redirect });
      const { exitCode, output } = await ompLogin(omp, bench.proxy.url("main"), bench.keys.primary);
      expect(exitCode).not.toBe(0);
      expect(output.replace(/\s+/g, "")).toContain(`redirectstoanotheraddress(HTTP${redirect.status})`);
      expect(redirected.fired).toBe(1);
      expect(asked(bench)).toEqual(BOTH);
      expect(await omp.readAgentFile(CONFIG)).toBe(before);
    }
  }
});

scenario("B1", "a refresh of either list", async (s) => {
  const { bench, omp } = await start(s, {});
  await signIn(omp, bench);
  await using rpc = await use(omp, "cliproxyapi/acme/writer");
  for (const { path } of LISTS) {
    for (const redirect of redirects(bench)) {
      bench.reset();
      const redirected = bench.proxy.inject({ path, redirect });
      expect(await command(rpc, "/cpa refresh")).toEqual([
        expect.stringContaining(`redirects to another address (HTTP ${redirect.status})`),
      ]);
      expect(redirected.fired).toBe(1);
      expect(asked(bench)).toEqual(BOTH);
    }
  }
  // The connection and its last list are still in use.
  bench.reset();
  expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
  expect(asked(bench)).toEqual(["/team/v1/chat/completions"]);
});

for (const protocol of PROTOCOL_CASES) {
  scenario("B1", `a message over ${protocol.name}`, async (s) => {
    const { channel, model, owners } = protocol;
    const path = pathOf(protocol, model);
    const { bench, omp } = await start(s, { channels: [channel] }, {}, owners.length > 0);
    await signIn(omp, bench);
    await using rpc = await use(omp, `cliproxyapi/${model}`);
    for (const redirect of redirects(bench)) {
      bench.reset();
      bench.proxy.inject({ method: "POST", path, redirect });
      const turn = await rpc.prompt("Hello");
      expect(turn).toMatchObject({ status: "error", error: expect.stringContaining(`${redirect.status}`) });
      await Bun.sleep(SETTLE_MS);
      expect(asked(bench)).toEqual([`/team${path}`]);
      expect(bench.upstreams[channel.kind].requests).toEqual([]);
      await expectFollowable(bench, path);
    }
    bench.reset();
    expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
  });
}

scenario("B1", "the handshake of a WebSocket", async (s) => {
  const { bench, omp } = await start(s, {}, { [WEBSOCKETS]: true });
  await signIn(omp, bench);
  for (const redirect of redirects(bench)) {
    bench.reset();
    const redirected = bench.proxy.inject({ upgrade: true, redirect });
    await using rpc = await use(omp, "cliproxyapi/acme/coder");
    const turn = await rpc.prompt("Hello");
    expect(turn).toMatchObject({
      status: "error",
      error: expect.stringContaining(`HTTP ${redirect.status}`),
    });
    expect(notices(turn.frames)).toEqual([
      expect.stringContaining("redirects WebSockets to another address"),
    ]);
    await Bun.sleep(SETTLE_MS);
    // The message is not sent in another way either.
    expect(attempts(bench)).toEqual([`handshake ${redirect.status}`]);
    expect(asked(bench)).toEqual(["/team/v1/responses"]);

    // Control: the same session does open one as soon as nothing is in the way.
    redirected[Symbol.dispose]();
    expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
    expect(attempts(bench).at(-1)).toBe("handshake 101");
  }
});

for (const search of SEARCHES) {
  scenario("B1", `a web search over ${search.name}`, async (s) => {
    const settings = { ...ONLY_CONFIGURED, "modelRoles.web": `cliproxyapi/${modelOf(search)}` };
    const { bench, omp } = await start(s, { channels: SEARCH_CHANNELS }, settings);
    await signIn(omp, bench);
    // The conversation uses another service, so only the searches ask CLIProxyAPI.
    const other = await omp.addOtherModel({ baseUrl: bench.upstreams.chat.url });
    await using rpc = await use(omp, other);
    for (const redirect of redirects(bench)) {
      bench.reset();
      searchOnce(bench);
      bench.proxy.inject({ method: "POST", path: search.path, redirect });
      expect(result(await rpc.prompt("Search for it"))).toContain(`(${redirect.status})`);
      expect(asked(bench)).toEqual([`/team${search.path}`]);
      await expectFollowable(bench, search.path);
    }
    bench.reset();
    searchOnce(bench);
    expect(result(await rpc.prompt("Search for it"))).toContain(PAGE.url);
  });
}
