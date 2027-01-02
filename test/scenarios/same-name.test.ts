import { expect } from "bun:test";
import { type Bench, startBench } from "../bench/index.ts";
import { ENHANCED_CATALOG } from "../bench/proxy.ts";
import { scenario } from "../runner/scenario.ts";
import { signIn } from "./support.ts";

interface ListedModel {
  provider: string;
  id: string;
  contextWindow: number;
}

/** Requests that only the extension makes. OMP asks for the plain list. */
const ownRequests = (bench: Bench) => bench.proxy.requests.filter(({ path }) => ENHANCED_CATALOG.test(path));

const provider = (fields: object) => JSON.stringify({ providers: { cliproxyapi: fields } });

for (const [name, file, content] of [
  [
    "discovery",
    "models.yml",
    (address: string) =>
      provider({ baseUrl: address, api: "openai-responses", discovery: { type: "openai-models-list" } }),
  ],
  [
    "apiKey",
    "models.yaml",
    (address: string) => provider({ baseUrl: address, api: "openai-responses", apiKey: "old-key" }),
  ],
  [
    "models",
    "models.yml",
    (address: string) =>
      provider({
        baseUrl: address,
        api: "openai-responses",
        apiKey: "old-key",
        models: [{ id: "old", reasoning: false }],
      }),
  ],
  ["a syntax error", "models.yml", () => "providers: {"],
] as const) {
  scenario("C10", `an entry with ${name} turns the extension off`, async (s) => {
    const bench = await s.use(startBench());
    const omp = await s.omp();
    await signIn(omp, bench);
    // Control: in this state the extension does send a request at every start.
    await omp.forgetModels();
    bench.reset();
    {
      await using _tui = await omp.tui();
      while (ownRequests(bench).length === 0) await Bun.sleep(50);
    }

    await omp.writeAgentFile(file, content(bench.proxy.url("team")));
    await omp.forgetModels();
    bench.reset();
    await using tui = await omp.tui();
    await tui.waitFor("CLIProxyAPI is off");
    await tui.submit("/cpa");
    await tui.waitFor(/Error: CLIProxyAPI is off/);
    const told = tui.history().replace(/\s+/g, " ");
    expect(told.replaceAll(" ", "")).toContain(file);
    expect(told).toContain("OMP itself can send a saved CLIProxyAPI key");
    expect(told).toContain('Rename "cliproxyapi"');
    expect(told).toContain("restart OMP");

    const login = await omp.run(["login", "cliproxyapi"]);
    expect(login.stderr).toContain("Unknown OAuth provider 'cliproxyapi'");
    await Bun.sleep(1_000);
    expect(ownRequests(bench)).toEqual([]);
  });
}

for (const [name, files] of [
  ["only modelOverrides", {}],
  ["a corrected models.yml next to an old models.json", { "models.json": provider({ apiKey: "old-key" }) }],
] as const) {
  scenario("C10", `${name} works, and the overrides apply`, async (s) => {
    const bench = await s.use(startBench());
    const omp = await s.omp();
    const overrides = { modelOverrides: { "acme/writer": { contextWindow: 77_000 } } };
    await omp.writeAgentFile("models.yml", provider(overrides));
    for (const [file, content] of Object.entries(files)) await omp.writeAgentFile(file, content);
    await signIn(omp, bench);

    await using rpc = await omp.rpc();
    const { models } = await rpc.request<{ models: ListedModel[] }>({ type: "get_available_models" });
    const windows = models.map(({ provider, id, contextWindow }) => [provider, id, contextWindow]);
    expect(windows).toContainEqual(["cliproxyapi", "acme/writer", 77_000]);
    // Control: a model without an override keeps the window that CLIProxyAPI announced.
    expect(windows).toContainEqual(["cliproxyapi", "acme/coder", 500_000]);
    const { frames } = await rpc.prompt("/cpa");
    const message = frames.find(({ method }) => method === "notify")?.message;
    expect(message).toStartWith("CLIProxyAPI is connected.");
  });
}
