import { expect } from "bun:test";
import { startForwardProxy } from "../bench/forward-proxy.ts";
import { startBench } from "../bench/index.ts";
import { temporaryDirectory, writePlugin } from "../drivers/fixtures.ts";
import { scenario } from "../runner/scenario.ts";

const MODEL = "acme/coder";
/** Only the old extension uses this name, so OMP can know it only from the model list it cached. */
const OLD_NAME = "Left by the old extension";
/** The control run shows that OMP opens its early connection well within this time. */
const SETTLE_MS = 3_000;

/** An extension with the same provider that used the Codex protocol and stored the real address. */
const oldExtension = (address: string, key: string) => `
  export default (pi) => pi.registerProvider("cliproxyapi", {
    baseUrl: ${JSON.stringify(address)},
    api: "openai-codex-responses",
    oauth: { name: "Old", login: async () => ${JSON.stringify(key)} },
    fetchDynamicModels: async () => [{
      id: ${JSON.stringify(MODEL)}, name: ${JSON.stringify(OLD_NAME)}, reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192,
    }],
  });`;

scenario("C11", async (s) => {
  const bench = await s.use(startBench());
  const key = bench.keys.primary;
  const external = await s.use(startForwardProxy({ keys: { old: key } }));

  // An old extension leaves a login, a cached Codex model and a session that uses it.
  const old = await s.use(temporaryDirectory());
  await writePlugin(old.path, "old-extension", oldExtension(`${bench.proxy.url("main")}/backend-api`, key));
  const omp = await s.omp({ extension: { kind: "directory", path: old.path } });
  expect((await omp.run(["login", "cliproxyapi"])).exitCode).toBe(0);
  const first = await omp.print("Hello", {
    args: ["--model", `cliproxyapi/${MODEL}`],
    env: { PI_CODEX_WEBSOCKET: "0" },
  });
  expect(first).toMatchObject({ exitCode: 0, stdout: "OK\n" });

  const resume = {
    args: ["--continue"],
    env: { PI_CODEX_WEBSOCKET: "1", HTTPS_PROXY: external.url, HTTP_PROXY: external.url },
  };
  const selected = { provider: "cliproxyapi", id: MODEL, name: OLD_NAME, api: "openai-codex-responses" };

  // Control: in this state OMP connects before anyone types, with the stored key, and the bench sees it.
  bench.reset();
  {
    await using rpc = await omp.rpc(resume);
    expect(await rpc.request({ type: "get_state" })).toMatchObject({ model: selected });
    await Bun.sleep(SETTLE_MS);
    expect(bench.proxy.requests).toMatchObject([
      { upgrade: true, keys: { authorization: "primary" }, client: { status: 101 } },
    ]);
  }

  await omp.run(["plugin", "uninstall", "old-extension"]);
  await omp.install();
  bench.reset();
  external.attempts.length = 0;

  {
    await using rpc = await omp.rpc(resume);
    // The old model really is selected. Otherwise there would be nothing to connect for.
    expect(await rpc.request({ type: "get_state" })).toMatchObject({ model: selected });
    await Bun.sleep(SETTLE_MS);
    expect((await rpc.prompt("Hello again")).status).toBe("error");
  }
  {
    const tui = await omp.tui(resume);
    await tui.waitFor(OLD_NAME);
    await Bun.sleep(SETTLE_MS);
    expect(await tui.exit()).toBe(0);
  }

  // Neither a request nor a handshake reached the old address or any other.
  expect(bench.proxy.requests).toEqual([]);
  expect(bench.upstreams.codex.requests).toEqual([]);
  // OMP does try to connect early, but only to the placeholder address, which no server can have. A proxy
  // is asked for a tunnel to it and never gets a request with headers, which is where the key would be.
  const { attempts } = external;
  expect(attempts.filter(({ method }) => method !== "CONNECT")).toEqual([]);
  expect(attempts.filter(({ keys }) => keys.length > 0)).toEqual([]);
  const own = attempts.filter(({ target }) => target.includes("cliproxyapi"));
  expect(own.filter(({ target }) => target !== "cliproxyapi.invalid:443")).toEqual([]);
  console.log(`C11: ${own.length} tunnels to the placeholder address requested, 0 handshakes, 0 requests`);
  // The old login is still where OMP keeps logins, and nowhere else.
  for (const path of await omp.filesContaining(key)) expect(path).toMatch(/^home\/\.omp\/agent\/agent\.db/);
});
