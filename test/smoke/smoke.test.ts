import { expect } from "bun:test";
import { startBench } from "../bench/index.ts";
import { scenario } from "../runner/scenario.ts";

// Not a product scenario. It shows that the bench, the drivers and the runner work together.
scenario("SMOKE", async (s) => {
  const bench = await s.use(startBench());
  const omp = await s.omp();

  const tui = await omp.tui();
  await tui.submit("/cpa");
  await tui.waitFor("CLIProxyAPI is not connected.");
  expect(await tui.exit()).toBe(0);
  expect(bench.proxy.requests).toEqual([]);

  // The same counter sees a request that is really made.
  await fetch(`${bench.proxy.url("team")}/v1/models?client_version=pi`);
  expect(bench.proxy.requests).toHaveLength(1);
});
