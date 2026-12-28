import { expect } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { type Bench, startBench } from "../bench/index.ts";
import { ENHANCED_CATALOG } from "../bench/proxy.ts";
import type { OmpProfile, TuiSession } from "../drivers/index.ts";
import { scenario } from "../runner/scenario.ts";
import { CONFIG, SNAPSHOT, signIn } from "./support.ts";

const MODEL = ["--model", "cliproxyapi/acme/coder"];
/** Time for anything OMP or the extension might still send after a start. */
const SETTLE_MS = 2_000;

const GET = { method: "GET", path: expect.stringMatching(ENHANCED_CATALOG), keys: { authorization: "primary" } };
const POST = { method: "POST", path: "/v1/responses", keys: { authorization: "primary" } };

async function converse(tui: TuiSession) {
  await tui.submit("Hello");
  await tui.waitFor("OK");
}

scenario("C3", "sign in with /login, restart, talk", async (s) => {
  const bench = await s.use(startBench());
  const omp = await s.omp();
  {
    await using first = await omp.tui();
    await first.submit("/login cliproxyapi");
    await first.answer("CLIProxyAPI address", bench.proxy.url("main"));
    await first.waitFor(/API key for[\s\S]*to submit/);
    await first.typeSecret(bench.keys.primary);
    first.press("enter");
    await first.waitFor("Credentials saved to");
    expect(await first.exit()).toBe(0);
  }
  bench.reset();

  await using tui = await omp.tui({ args: MODEL });
  await converse(tui);
  await Bun.sleep(SETTLE_MS);
  // The saved list fits, so the start itself asks for nothing.
  expect(bench.proxy.requests).toMatchObject([{ ...POST, client: { status: 200 } }]);
  expect(tui.everShown("API key for")).toBe(false);
});

const saved = async (omp: OmpProfile, name: string) => JSON.parse((await omp.readAgentFile(name)) ?? "null");

/** What can be wrong with the list the extension saved, while the connection is fine and OMP has a fresh list. */
const UNUSABLE: [string, (omp: OmpProfile) => Promise<unknown>][] = [
  ["is missing", (omp) => rm(join(omp.agentDir, SNAPSHOT))],
  ["is damaged", (omp) => omp.writeAgentFile(SNAPSHOT, "{")],
  [
    "is from another connection",
    async (omp) => {
      const snapshot = await saved(omp, SNAPSHOT);
      await omp.writeAgentFile(SNAPSHOT, JSON.stringify({ ...snapshot, digest: "0".repeat(64) }));
    },
  ],
  [
    "has other models than OMP",
    async (omp) => {
      const { rows, ...snapshot } = await saved(omp, SNAPSHOT);
      const changed = { ...rows, "acme/new": rows["acme/coder"] };
      await omp.writeAgentFile(SNAPSHOT, JSON.stringify({ ...snapshot, rows: changed }));
    },
  ],
];

for (const [state, spoil] of UNUSABLE) {
  scenario("C3", `a model list that ${state} is fetched at the start`, async (s) => {
    const bench = await s.use(startBench());
    const omp = await s.omp();
    await signIn(omp, bench);
    const before = await saved(omp, SNAPSHOT);
    const repaired = async () => {
      const { fetchedAt, ...snapshot } = await saved(omp, SNAPSHOT);
      expect(snapshot).toEqual({ digest: before.digest, mode: "default", rows: before.rows });
      expect(Date.parse(fetchedAt)).toBeGreaterThan(Date.parse(before.fetchedAt));
    };

    // Without a terminal, the first message already has the new list.
    await spoil(omp);
    bench.reset();
    {
      await using rpc = await omp.rpc({ args: MODEL });
      expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
      expect(bench.proxy.requests).toMatchObject([GET, POST]);
      await repaired();
    }

    await spoil(omp);
    bench.reset();
    await using tui = await omp.tui({ args: MODEL });
    await requested(bench, 1);
    await Bun.sleep(SETTLE_MS);
    expect(bench.proxy.requests).toMatchObject([GET]);
    await repaired();
    await converse(tui);
    expect(bench.proxy.requests).toMatchObject([GET, POST]);
  });
}

async function requested(bench: Bench, count: number) {
  const deadline = Date.now() + 10_000;
  while (bench.proxy.requests.length < count) {
    if (Date.now() > deadline) throw new Error(`Only ${bench.proxy.requests.length} requests arrived`);
    await Bun.sleep(20);
  }
}

scenario("C3", "a start without any saved list asks once, whoever asks", async (s) => {
  const bench = await s.use(startBench());
  const omp = await s.omp();
  await signIn(omp, bench);
  await omp.forgetModels();
  await rm(join(omp.agentDir, SNAPSHOT));
  bench.reset();
  // Slow enough that the refreshes OMP starts by itself overlap.
  bench.proxy.inject({ path: ENHANCED_CATALOG, delay: 500 });
  await using tui = await omp.tui({ args: MODEL });
  await converse(tui);
  await Bun.sleep(SETTLE_MS);
  expect(bench.proxy.requests).toMatchObject([GET, POST]);
});

scenario("C3", "the interface does not wait for a slow service", async (s) => {
  const bench = await s.use(startBench());
  const omp = await s.omp();
  await signIn(omp, bench);
  await rm(join(omp.agentDir, SNAPSHOT));
  bench.reset();
  const release = Promise.withResolvers<void>();
  bench.proxy.inject({ path: ENHANCED_CATALOG, delay: release.promise });
  await using tui = await omp.tui({ args: MODEL });
  await tui.submit("/cpa");
  await tui.waitFor("CLIProxyAPI is connected.");
  expect(bench.proxy.requests).toMatchObject([{ ...GET, client: { status: null } }]);
  release.resolve();
});

scenario("C3", "a connection that was never confirmed is not refreshed at the start", async (s) => {
  const bench = await s.use(startBench());
  const omp = await s.omp();
  await signIn(omp, bench);
  await rm(join(omp.agentDir, SNAPSHOT));
  await omp.writeAgentFile(
    CONFIG,
    JSON.stringify({ ...(await saved(omp, CONFIG)), baseUrl: bench.proxy.url("team") }),
  );
  bench.reset();
  await using _tui = await omp.tui();
  await Bun.sleep(SETTLE_MS);
  expect(bench.proxy.requests).toEqual([]);
});
