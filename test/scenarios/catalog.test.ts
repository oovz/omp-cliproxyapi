import { expect } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { type Bench, startBench } from "../bench/index.ts";
import { ENHANCED_CATALOG, type Injection, OWNERSHIP_CATALOG } from "../bench/proxy.ts";
import type { OmpProfile, RpcSession } from "../drivers/index.ts";
import { type Scenario, scenario } from "../runner/scenario.ts";
import { ageModels, CONFIG, notices, SNAPSHOT, signIn, wrapped } from "./support.ts";

const select = (id: string) => ["--model", `cliproxyapi/${id}`];
/** Time for anything OMP or the extension might still send. */
const SETTLE_MS = 2_000;

const GET = { method: "GET", path: expect.stringMatching(ENHANCED_CATALOG) };
const POST = { method: "POST", path: "/v1/responses" };

/** The first notice of a new session, which can still be starting. */
async function firstNotice(rpc: RpcSession): Promise<string> {
  await rpc.waitFor(({ method }) => method === "notify");
  return notices(rpc.frames).join("\n---\n");
}

/** What a command shows. */
const command = async (rpc: RpcSession, text: string) => notices((await rpc.prompt(text)).frames);

async function offered(rpc: RpcSession): Promise<string[]> {
  const { models } = await rpc.request<{ models: { provider: string; id: string }[] }>({
    type: "get_available_models",
  });
  return models.flatMap(({ provider, id }) => (provider === "cliproxyapi" ? [id] : [])).sort();
}

/**
 * Right after its start OMP can show the list from its cache once more, later than the refresh. The extension
 * then puts the new one back.
 */
async function eventuallyOffered(rpc: RpcSession, ids: string[]) {
  await Bun.sleep(SETTLE_MS);
  expect(await offered(rpc)).toEqual(ids);
}

interface Row {
  slug: string;
  visibility: string;
  [field: string]: unknown;
}

/** Change the list of models from now on. The rest of each row is what CLIProxyAPI really announces. */
const rewriteModels = (bench: Bench, change: (rows: Row[]) => Row[]) =>
  bench.proxy.inject({
    path: ENHANCED_CATALOG,
    rewrite: ({ models, ...rest }) => ({ ...rest, models: change(models) }),
  });

/** A profile that is signed in, and the bench without records of the sign-in. */
async function connected(s: Scenario, settings?: Record<string, unknown>) {
  const bench = await s.use(startBench());
  const omp = await s.omp({ settings });
  await signIn(omp, bench);
  bench.reset();
  return { bench, omp };
}

async function expectAnswer(bench: Bench, rpc: RpcSession) {
  bench.proxy.requests.length = 0;
  expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
  expect(bench.proxy.requests).toMatchObject([POST]);
}

async function expectRefusal(bench: Bench, rpc: RpcSession, reason: string) {
  bench.proxy.requests.length = 0;
  expect(await rpc.prompt("Hello")).toMatchObject({
    status: "error",
    error: expect.stringContaining(reason),
  });
  expect(bench.proxy.requests).toEqual([]);
}

scenario("D1", "only visible models are offered, and new ones appear with /cpa refresh", async (s) => {
  const { bench, omp } = await connected(s);
  await using rpc = await omp.rpc({ args: select("acme/coder") });
  expect(await offered(rpc)).toEqual(["acme/coder", "acme/writer"]);
  const change = rewriteModels(bench, (rows) => {
    const [first] = rows as [Row, ...Row[]];
    return [
      ...rows.map((row) => (row.slug === "acme/writer" ? { ...row, visibility: "hide" } : row)),
      { ...first, slug: "acme/new" },
      { ...first, slug: "acme/hidden", visibility: "hide" },
    ];
  });
  expect(await command(rpc, "/cpa refresh")).toEqual([
    "The model list is up to date. 2 models are available.",
  ]);
  expect(change.fired).toBe(1);
  await eventuallyOffered(rpc, ["acme/coder", "acme/new"]);
  expect(bench.proxy.requests).toMatchObject([GET]);
  await rpc.request({ type: "set_model", provider: "cliproxyapi", modelId: "acme/new" });
  await rpc.request({ type: "set_model", provider: "cliproxyapi", modelId: "acme/coder" });
  await expectAnswer(bench, rpc);
});

for (const [name, change] of [
  ["empty", () => []],
  ["fully hidden", (rows: Row[]) => rows.map((row) => ({ ...row, visibility: "hide" }))],
] as const) {
  scenario("D1", `an ${name} list is a success that stops the current model`, async (s) => {
    const { bench, omp } = await connected(s);
    await using rpc = await omp.rpc({ args: select("acme/coder") });
    const changed = rewriteModels(bench, change);
    expect((await command(rpc, "/cpa refresh")).sort()).toEqual([
      expect.stringMatching(/^CLIProxyAPI no longer offers acme\/coder.*\/model\.$/),
      "The model list is up to date, but CLIProxyAPI offers no models.",
    ]);
    await eventuallyOffered(rpc, []);
    await expectRefusal(bench, rpc, "does not contain this model");

    changed[Symbol.dispose]();
    expect(await command(rpc, "/cpa refresh")).toEqual([
      "The model list is up to date. 2 models are available.",
    ]);
    await expectAnswer(bench, rpc);
  });
}

const FAILURES: [string, Pick<Injection, "respond" | "delay">, string][] = [
  ["403", { respond: { status: 403, body: { error: "forbidden" } } }, "HTTP 403"],
  ["503", { respond: { status: 503, body: { error: { message: "overloaded" } } } }, "HTTP 503"],
  // Only the exact answers of CLIProxyAPI say something about the user's key.
  [
    "a 401 of something else",
    { respond: { status: 401, body: { error: { message: "Invalid API key" } } } },
    "HTTP 401",
  ],
  ["a web page", { respond: { body: "<html>Sign in</html>" } }, "not with a CLIProxyAPI model list"],
  ["broken JSON", { respond: { body: '{"models":[' } }, "not with a CLIProxyAPI model list"],
  ["no answer at all", { delay: new Promise<void>(() => {}) }, "did not answer within 10 seconds"],
];

scenario("D2", "with a saved list, everything stays usable and the failure is shown", async (s) => {
  const { bench, omp } = await connected(s);
  const before = await omp.readAgentFile(SNAPSHOT);
  await using rpc = await omp.rpc({ args: select("acme/coder") });
  for (const [name, failure, reason] of FAILURES) {
    const active = bench.proxy.inject({ path: ENHANCED_CATALOG, ...failure });
    const shown = await command(rpc, "/cpa refresh");
    expect([name, shown]).toEqual([name, [expect.stringContaining(reason)]]);
    expect(shown[0]).toStartWith("The model list could not be refreshed.");
    expect(shown[0]).toEndWith("The previous model list stays in use.");
    expect(active.fired).toBe(1);
    const [status] = await command(rpc, "/cpa status");
    expect(status).toContain("Model list: 2 models, fetched ");
    expect(status).toContain("Last refresh: failed. ");
    expect(status).toContain(reason);
    expect(await offered(rpc)).toEqual(["acme/coder", "acme/writer"]);
    expect(await omp.readAgentFile(SNAPSHOT)).toBe(before);
    active[Symbol.dispose]();
    await expectAnswer(bench, rpc);
  }
  await command(rpc, "/cpa refresh");
  expect((await command(rpc, "/cpa status"))[0]).not.toContain("Last refresh");
});

scenario(
  "D2",
  "without a saved list nothing is sent, and the failure is not shown as an empty list",
  async (s) => {
    const { bench, omp } = await connected(s);
    await using rpc = await omp.rpc({ args: select("acme/coder") });
    await rm(join(omp.agentDir, SNAPSHOT));
    for (const [name, failure, reason] of FAILURES) {
      const active = bench.proxy.inject({ path: ENHANCED_CATALOG, ...failure });
      const shown = await command(rpc, "/cpa refresh");
      expect([name, shown]).toEqual([name, [expect.stringContaining(reason)]]);
      expect(shown[0]).toEndWith("There is no model list now, so nothing is sent until a refresh succeeds.");
      expect(active.fired).toBe(1);
      expect((await command(rpc, "/cpa status"))[0]).toContain("Model list: none. Run /cpa refresh");
      expect(await omp.readAgentFile(SNAPSHOT)).toBeUndefined();
      await expectRefusal(bench, rpc, "There is no CLIProxyAPI model list");
      active[Symbol.dispose]();
    }
    expect(await command(rpc, "/cpa refresh")).toEqual([
      "The model list is up to date. 2 models are available.",
    ]);
    await expectAnswer(bench, rpc);
  },
);

scenario("D2", "a refresh that fails at the start is reported without any command", async (s) => {
  const { bench, omp } = await connected(s);
  await rm(join(omp.agentDir, SNAPSHOT));
  bench.proxy.inject({ path: ENHANCED_CATALOG, respond: { status: 503 } });
  await using rpc = await omp.rpc({ args: select("acme/coder") });
  expect(await firstNotice(rpc)).toMatch(/HTTP 503[^\n]*\nThere is no model list now[^\n]*$/);
  await using tui = await omp.tui({ args: select("acme/coder") });
  await tui.waitFor(wrapped("There is no model list now"));
  expect(tui.everShown("HTTP 503")).toBe(true);
});

const REJECTION = { status: 401, body: { error: "Invalid API key" } };

scenario("D3", async (s) => {
  const { bench, omp } = await connected(s);
  {
    await using rpc = await omp.rpc({ args: select("acme/coder") });
    await expectAnswer(bench, rpc);
    const rejected = bench.proxy.inject({ path: ENHANCED_CATALOG, respond: REJECTION });
    const shown = await command(rpc, "/cpa refresh");
    expect(rejected.fired).toBe(1);
    expect(shown).toEqual([
      expect.stringMatching(/rejected this API key\.[^\n]*\/cpa key\.\nThere is no model list now/),
    ]);
    expect(await omp.readAgentFile(SNAPSHOT)).toBeUndefined();
    // OMP still has its own list, which must not be enough.
    expect(await offered(rpc)).toEqual(["acme/coder", "acme/writer"]);
    await expectRefusal(bench, rpc, "Run /cpa key");
  }
  await using restarted = await omp.rpc({ args: select("acme/coder") });
  expect(await firstNotice(restarted)).toContain("rejected this API key");
  await expectRefusal(bench, restarted, "Run /cpa key");
});

scenario("D4", async (s) => {
  const { bench, omp } = await connected(s);
  const removed = () => rewriteModels(bench, (rows) => rows.filter(({ slug }) => slug !== "acme/coder"));
  {
    await using tui = await omp.tui({ args: select("acme/coder") });
    await tui.submit("Hello");
    await tui.waitFor("OK");
    removed();
    await tui.submit("/cpa refresh");
    await tui.waitFor(wrapped("CLIProxyAPI no longer offers acme/coder"));
    await tui.waitFor(wrapped("Choose another model with /model."));
    bench.proxy.requests.length = 0;
    await tui.submit("Hello again");
    await tui.waitFor(wrapped("does not contain this model, so nothing was sent."));
    expect(bench.proxy.requests).toEqual([]);
    expect(await tui.exit()).toBe(0);
  }

  // The conversation is opened again, and OMP remembers which model it used.
  await using tui = await omp.tui({ args: ["--continue"] });
  await tui.waitFor(wrapped("Could not restore model cliproxyapi/acme/coder"));
  bench.upstreams.chat.enqueue({ text: "From another model" });
  await tui.submit("Hello");
  await tui.waitFor("From another model");
  expect(bench.proxy.requests.map(({ body }) => body?.model)).toEqual(["acme/writer"]);
});

scenario("D5", "refreshes at the same time are one request", async (s) => {
  const { bench, omp } = await connected(s);
  await using rpc = await omp.rpc({ args: select("acme/coder") });
  const release = Promise.withResolvers<void>();
  const held = bench.proxy.inject({
    path: ENHANCED_CATALOG,
    delay: release.promise,
    rewrite: ({ models }) => ({ models: models.slice(0, 1) }),
  });
  const both = Promise.all([command(rpc, "/cpa refresh"), command(rpc, "/cpa refresh")]);
  while (held.fired === 0) await Bun.sleep(20);
  await Bun.sleep(500);
  release.resolve();
  await both;
  const results = notices(rpc.frames).filter((text) => text.startsWith("The model list is up to date."));
  expect(results).toHaveLength(2);
  expect(bench.proxy.requests).toMatchObject([GET]);
  const { rows } = JSON.parse((await omp.readAgentFile(SNAPSHOT)) ?? "");
  expect(Object.keys(rows)).toHaveLength(1);
  await eventuallyOffered(rpc, Object.keys(rows));
});

scenario("D5", "a change that arrives with a refresh by OMP applies to the next message", async (s) => {
  const bench = await s.use(startBench());
  const omp = await s.omp();
  await omp.writeAgentFile(CONFIG, JSON.stringify({ routeByModelFamily: true }));
  await signIn(omp, bench);
  // Not old enough for a refresh at the start.
  ageModels(omp, 10);
  bench.reset();
  await using tui = await omp.tui({ args: select("acme/coder") });
  await tui.submit("Hello");
  await tui.waitFor("OK");
  expect(bench.proxy.requests).toMatchObject([POST]);

  const changed = bench.proxy.inject({
    path: OWNERSHIP_CATALOG,
    rewrite: ({ data, ...rest }) => ({
      ...rest,
      data: data.map((model: { id: string }) =>
        model.id === "acme/coder" ? { ...model, owned_by: "moonshot" } : model,
      ),
    }),
  });
  bench.proxy.requests.length = 0;
  // OMP only does this once its own work after the start is done, and shows no sign of that.
  while (changed.fired === 0) {
    await tui.submit("/model");
    await tui.waitFor("All available models");
    await Bun.sleep(1_000);
    tui.press("escape");
    await tui.waitUntilGone("All available models");
  }
  await tui.waitFor(wrapped("CLIProxyAPI changed acme/coder."));
  await tui.waitFor(wrapped("Its protocol is now OpenAI Chat Completions."));
  expect(changed.fired).toBe(1);
  expect(bench.proxy.requests.map(({ path }) => path).sort()).toEqual([
    "/v1/models",
    "/v1/models?client_version=pi",
  ]);
  bench.proxy.requests.length = 0;
  bench.upstreams.codex.enqueue({ text: "Second answer" });
  await tui.submit("Hello again");
  await tui.waitFor("Second answer");
  expect(bench.proxy.requests).toMatchObject([{ method: "POST", path: "/v1/chat/completions" }]);
});

scenario("D5", "/cpa refresh asks no other provider, even if its list is old", async (s) => {
  const { bench, omp } = await connected(s);
  let asked = 0;
  const other = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      asked += 1;
      return Response.json({ object: "list", data: [{ id: "other-model", object: "model" }] });
    },
  });
  await s.use({ [Symbol.asyncDispose]: () => other.stop(true) });
  const provider = {
    baseUrl: `http://127.0.0.1:${other.port}/v1`,
    api: "openai-responses",
    apiKey: "other-provider-key",
    discovery: { type: "openai-models-list" },
  };
  await omp.writeAgentFile("models.yml", JSON.stringify({ providers: { other: provider } }));
  await using rpc = await omp.rpc({ args: select("acme/coder") });
  await Bun.sleep(SETTLE_MS);
  expect(asked).toBeGreaterThan(0);
  ageModels(omp);
  asked = 0;
  bench.proxy.requests.length = 0;
  await command(rpc, "/cpa refresh");
  await Bun.sleep(SETTLE_MS);
  expect(asked).toBe(0);
  expect(bench.proxy.requests).toMatchObject([GET]);

  // Control: the list was old enough for a request.
  ageModels(omp);
  await using _next = await omp.rpc({ args: select("acme/coder") });
  await Bun.sleep(SETTLE_MS);
  expect(asked).toBeGreaterThan(0);
});

scenario("D5", "a second main session in the same process does not double anything", async (s) => {
  const { bench, omp } = await connected(s);
  await using acp = omp.acp();
  await acp.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  /** Models that OMP recorded for a conversation, in order. */
  const recorded = async (sessionId: string) => {
    const files = new Bun.Glob(`**/*${sessionId}*.jsonl`).scan({ cwd: omp.agentDir, absolute: true });
    const [file = ""] = await Array.fromAsync(files);
    const entries = (await Bun.file(file).text()).trim().split("\n");
    return entries
      .map((line) => JSON.parse(line))
      .filter(({ type }) => type === "model_change")
      .map(({ model }) => model);
  };
  const open = async () => {
    const { sessionId } = await acp.request<{ sessionId: string }>("session/new", {
      ...{ cwd: omp.projectDir, mcpServers: [] },
    });
    const model = { configId: "model", value: "cliproxyapi/acme/coder" };
    await acp.request("session/set_config_option", { sessionId, ...model });
    await say(sessionId, "Hello");
    return sessionId;
  };
  const say = (sessionId: string, text: string) =>
    acp.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });

  const first = await open();
  await acp.request("session/close", { sessionId: first });
  const second = await open();
  const before = [await recorded(first), await recorded(second)] as const;
  expect(before[1].at(-1)).toBe("cliproxyapi/acme/coder");

  rewriteModels(bench, (rows) => rows.map((row) => ({ ...row, context_window: 123_000 })));
  bench.proxy.requests.length = 0;
  await say(second, "/cpa refresh");
  await say(second, "Hello");
  expect(bench.proxy.requests).toMatchObject([GET, POST]);
  // Every selection is recorded in its conversation.
  expect(await recorded(second)).toEqual([...before[1], "cliproxyapi/acme/coder"]);
  expect(await recorded(first)).toEqual(before[0]);
  // An editor shows no notices, so OMP writes them to its log, with a delay.
  const shown = async () => {
    const logs = new Bun.Glob(".omp/logs/*.log").scan({ cwd: omp.home, absolute: true, dot: true });
    const texts = await Promise.all((await Array.fromAsync(logs)).map((path) => Bun.file(path).text()));
    const lines = texts.join("\n").split("\n");
    return lines.filter((line) => line.includes("ACP extension notification"));
  };
  while (!(await shown()).some((line) => line.includes("The model list is up to date.")))
    await Bun.sleep(100);
  // Neither session said anything else, so the closed one did not react to the new list at all.
  expect(await shown()).toEqual([
    expect.stringContaining("CLIProxyAPI changed acme/coder."),
    expect.stringContaining("The model list is up to date."),
  ]);
});

/** Both ways to see the status, which must not ask anybody anything. */
async function status(bench: Bench, rpc: RpcSession): Promise<string> {
  const before = bench.proxy.requests.length;
  const [text = ""] = await command(rpc, "/cpa status");
  const [overview] = await command(rpc, "/cpa");
  expect(overview).toStartWith(`${text}\n\nCommands:\n`);
  for (const name of ["status", "refresh", "url", "key"]) expect(overview).toContain(`/cpa ${name}`);
  expect(bench.proxy.requests).toHaveLength(before);
  for (const key of Object.values(bench.keys)) expect(overview).not.toContain(key);
  return text;
}

const NOT_APPLICABLE = "does not apply, because the current model is not from CLIProxyAPI";

const start = async (omp: OmpProfile) => omp.rpc({ args: ["--model", await omp.addOtherModel()] });

scenario("D9", "not connected", async (s) => {
  const bench = await s.use(startBench());
  const omp = await s.omp();
  await using rpc = await start(omp);
  const text = await status(bench, rpc);
  expect(text).toStartWith(
    "CLIProxyAPI is not connected. Run /login and choose CLIProxyAPI.\nAddress: http://127.0.0.1:8317\n",
  );
  expect(text).toContain("Model list: not available without a connection\n");
  expect(await command(rpc, "/cpa refresh")).toEqual([
    "CLIProxyAPI is not connected. Run /login and choose CLIProxyAPI.",
  ]);
  expect(bench.proxy.requests).toEqual([]);
});

scenario("D9", "the address does not fit the key", async (s) => {
  const { bench, omp } = await connected(s);
  const settings = JSON.parse((await omp.readAgentFile(CONFIG)) ?? "");
  await omp.writeAgentFile(CONFIG, JSON.stringify({ ...settings, baseUrl: bench.proxy.url("team") }));
  await using rpc = await omp.rpc({ args: select("acme/coder") });
  await firstNotice(rpc);
  const text = await status(bench, rpc);
  expect(text).toContain("Run /login or /cpa key to confirm the connection.");
  expect(text).toContain(`Address: ${bench.proxy.url("team")}`);
  expect(text).toContain("Model list: not available without a connection");
  expect(await command(rpc, "/cpa refresh")).toEqual([
    expect.stringContaining("Run /login or /cpa key to confirm the connection."),
  ]);
  expect(bench.proxy.requests).toEqual([]);
});

scenario("D9", "connected, after a failed refresh, and with another setting for routing", async (s) => {
  const { bench, omp } = await connected(s);
  await using rpc = await omp.rpc({ args: select("acme/coder") });
  const text = await status(bench, rpc);
  expect(text.split("\n").slice(0, 5)).toEqual([
    "CLIProxyAPI is connected.",
    `Address: ${bench.proxy.url("main")}`,
    expect.stringMatching(/^Model list: 2 models, fetched \d{1,2} \w{3,4} \d{4}, \d\d:\d\d$/),
    "Routing by model owner: off",
    "Protocol of the current model: OpenAI Responses, the default",
  ]);

  const failing = bench.proxy.inject({ path: ENHANCED_CATALOG, respond: { status: 503 } });
  await command(rpc, "/cpa refresh");
  expect(await status(bench, rpc)).toMatch(/\nLast refresh: failed\. .*HTTP 503/);
  failing[Symbol.dispose]();

  const settings = JSON.parse((await omp.readAgentFile(CONFIG)) ?? "");
  await omp.writeAgentFile(CONFIG, JSON.stringify({ ...settings, routeByModelFamily: true }));
  const other = await status(bench, rpc);
  expect(other).toMatch(/\nModel list: .*other routing setting\. Run \/cpa refresh\n/);
  expect(other).toContain("Routing by model owner: on\n");
  await command(rpc, "/cpa refresh");
  expect(await status(bench, rpc)).not.toContain("other routing setting");
  await rpc.request({ type: "set_model", provider: "cliproxyapi", modelId: "acme/writer" });
  expect(await status(bench, rpc)).toContain(
    "Protocol of the current model: OpenAI Chat Completions, because of the model owner (moonshot)",
  );
});

scenario("D9", "the current model belongs to another provider", async (s) => {
  const { bench, omp } = await connected(s);
  await using rpc = await start(omp);
  const text = await status(bench, rpc);
  expect(text).toStartWith("CLIProxyAPI is connected.\n");
  expect(text).toContain("Model list: 2 models, fetched ");
  expect(text).toContain(`Protocol of the current model: ${NOT_APPLICABLE}`);
  expect(text).toContain(`Prompt cache: ${NOT_APPLICABLE}`);
});
