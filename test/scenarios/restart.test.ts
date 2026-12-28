import { Database } from "bun:sqlite";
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

const GET = {
  method: "GET",
  path: expect.stringMatching(ENHANCED_CATALOG),
  keys: { authorization: "primary" },
};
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

/** Make the list that OMP keeps so old that OMP refreshes it by itself. */
function ageModels(omp: OmpProfile) {
  const db = new Database(join(omp.agentDir, "models.db"));
  try {
    db.run("PRAGMA busy_timeout = 5000");
    const old = Date.now() - 3 * 3_600_000;
    db.run("UPDATE model_cache SET updated_at = ?", [old]);
    db.run("UPDATE model_cache_freshness SET updated_at = ?, payload_updated_at = ?", [old, old]);
  } finally {
    db.close();
  }
}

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
    "was made for another way of routing",
    async (omp) =>
      omp.writeAgentFile(SNAPSHOT, JSON.stringify({ ...(await saved(omp, SNAPSHOT)), mode: "family" })),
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

for (const delay of [undefined, 500]) {
  const speed = delay ? "a slow" : "a fast";
  scenario(
    "C3",
    `OMP's own refreshes of an old list and the one for a missing file are one, with ${speed} service`,
    async (s) => {
      const bench = await s.use(startBench());
      const omp = await s.omp();
      await signIn(omp, bench);
      ageModels(omp);
      await rm(join(omp.agentDir, SNAPSHOT));
      bench.reset();
      if (delay) bench.proxy.inject({ path: ENHANCED_CATALOG, delay });
      await using tui = await omp.tui({ args: MODEL });
      await requested(bench, 1);
      await Bun.sleep(SETTLE_MS);
      expect(bench.proxy.requests).toMatchObject([GET]);
      await converse(tui);
    },
  );
}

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

interface OfferedModel {
  provider: string;
  id: string;
  thinking?: { effortRouting?: Record<string, string> };
}

for (const [name, thinking, routes] of [
  ["that OMP shows as one", undefined, ["team/kimi-k2", "team/kimi-k2-thinking"]],
  // OMP then no longer knows the second model. No refresh can change that, so none is started.
  ["whose levels the user replaced", { mode: "effort", efforts: ["low"] }, undefined],
] as const) {
  scenario("C3", `a pair of models ${name} does not cause a refresh at every start`, async (s) => {
    const models = [
      { name: "a", alias: "team/kimi-k2" },
      { name: "b", alias: "team/kimi-k2-thinking" },
    ];
    const bench = await s.use(startBench({ channels: [{ kind: "chat", name: "moonshot", models }] }));
    const omp = await s.omp();
    if (thinking) {
      const cliproxyapi = { modelOverrides: { "team/*": { thinking } } };
      await omp.writeAgentFile("models.yml", JSON.stringify({ providers: { cliproxyapi } }));
    }
    await signIn(omp, bench);
    expect(Object.keys((await saved(omp, SNAPSHOT)).rows).sort()).toEqual(models.map(({ alias }) => alias));
    bench.reset();
    await using rpc = await omp.rpc({ args: ["--model", "cliproxyapi/team/kimi-k2"] });
    const offered = await rpc.request<{ models: OfferedModel[] }>({ type: "get_available_models" });
    const own = offered.models.filter(({ provider }) => provider === "cliproxyapi");
    expect(own.map(({ id }) => id)).toEqual(["team/kimi-k2"]);
    const { effortRouting } = own[0]?.thinking ?? {};
    expect<unknown>(effortRouting && [...new Set(Object.values(effortRouting))].sort()).toEqual(routes);
    await Bun.sleep(SETTLE_MS);
    expect(bench.proxy.requests).toEqual([]);
  });
}
