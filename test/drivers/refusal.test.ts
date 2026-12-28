import { expect, test } from "bun:test";
import { join } from "node:path";
import { startBench } from "../bench/index.ts";
import { CONFIG, SNAPSHOT, signIn } from "../scenarios/support.ts";
import { OmpProfile } from "./profile.ts";
import type { RpcTurn } from "./rpc.ts";

// What the extension refuses to send, in the released OMP with its usual settings, which repeat failed
// requests. The conditions themselves are covered by the unit tests.

const MODEL = "gpt-5.5";

const notices = ({ frames }: RpcTurn) =>
  frames.filter(({ method }) => method === "notify").map(({ message }) => message);

test("a refused message is not repeated, and the user gets the reason as an error and as a notice", async () => {
  await using bench = await startBench({
    channels: [{ kind: "codex", models: [{ name: MODEL, alias: MODEL }] }],
  });
  await using omp = await OmpProfile.create({ settings: { "providers.webKeyless": false } });
  await signIn(omp, bench);
  await using rpc = await omp.rpc({ args: ["--model", `cliproxyapi/${MODEL}`] });
  expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });

  const saved = {
    [CONFIG]: (await omp.readAgentFile(CONFIG)) ?? "",
    [SNAPSHOT]: (await omp.readAgentFile(SNAPSHOT)) ?? "",
  };
  const row = { api: "openai-completions", websockets: false, grammarTools: false };
  for (const [file, change, reason] of [
    [CONFIG, { baseUrl: bench.proxy.url("team") }, "Run /login or /cpa key"],
    [SNAPSHOT, { digest: "another connection" }, "There is no CLIProxyAPI model list"],
    [SNAPSHOT, { rows: {} }, "does not contain this model"],
    [SNAPSHOT, { rows: { [MODEL]: row } }, "gives this model another protocol"],
  ] as const) {
    bench.reset();
    await omp.writeAgentFile(file, JSON.stringify({ ...JSON.parse(saved[file]), ...change }));
    const turn = await rpc.prompt("Hello");
    expect(turn).toMatchObject({ status: "error", error: expect.stringContaining(reason) });
    expect(notices(turn)).toEqual([turn.error]);
    expect(turn.frames.filter(({ type }) => type.startsWith("auto_retry"))).toEqual([]);
    expect(bench.proxy.requests).toEqual([]);
    await omp.writeAgentFile(file, saved[file]);
  }

  // The path of the profile can contain a number that looks like a status, so only the notice names it.
  bench.reset();
  await omp.writeAgentFile(CONFIG, "{");
  const stopped = await rpc.prompt("Hello");
  expect(stopped).toMatchObject({
    status: "error",
    error: expect.stringContaining("settings file is damaged"),
  });
  expect(stopped.error).not.toContain(omp.agentDir);
  expect(notices(stopped)).toEqual([expect.stringContaining(join(omp.agentDir, CONFIG))]);
  expect(stopped.frames.filter(({ type }) => type.startsWith("auto_retry"))).toEqual([]);
  expect(bench.proxy.requests).toEqual([]);
  expect(await omp.readAgentFile(CONFIG)).toBe("{");
  await omp.writeAgentFile(CONFIG, saved[CONFIG]);

  // The same session goes on as soon as the state is right again. A search is refused by itself.
  bench.reset();
  bench.upstreams.codex.enqueue({ tools: [{ name: "web_search", arguments: { query: "anything" } }] });
  const turn = await rpc.prompt("Search");
  expect(turn).toMatchObject({ status: "completed", text: "OK" });
  const refusal = expect.stringContaining("cannot search the web through CLIProxyAPI");
  expect(notices(turn)).toEqual([refusal]);
  expect(turn.frames.filter(({ type }) => type === "tool_execution_end")).toMatchObject([
    { toolName: "web_search", result: { content: [{ type: "text", text: refusal }] } },
  ]);
  expect(bench.proxy.requests).toHaveLength(2);

  // Control: this OMP does repeat a failure that may pass.
  bench.reset();
  bench.upstreams.codex.enqueue({ status: 503 });
  const repeated = await rpc.prompt("Hello");
  expect(repeated).toMatchObject({ status: "completed", text: "OK" });
  expect(repeated.frames.filter(({ type }) => type === "auto_retry_start")).toHaveLength(1);
  expect(bench.proxy.requests).toHaveLength(2);
}, 120_000);

// OMP's Messages adapter calls every error of a request a connection error, which its session repeats.
test("a Messages request stopped halfway names the reason and is not repeated", async () => {
  const model = "acme/thinker";
  await using bench = await startBench({
    channels: [{ kind: "claude", models: [{ name: "claude-test", alias: model }] }],
  });
  await using omp = await OmpProfile.create();
  await omp.writeAgentFile(CONFIG, JSON.stringify({ routeByModelFamily: true }));
  await signIn(omp, bench);
  const saved = JSON.parse((await omp.readAgentFile(CONFIG)) ?? "");
  await using rpc = await omp.rpc({ args: ["--model", `cliproxyapi/${model}`] });
  // After this answer OMP's adapter sends the same message again, without cache breakpoints.
  const message = "cache_control: Extra inputs are not permitted";
  const rejection = {
    ...{ method: "POST", times: 1 },
    respond: { status: 400, body: { error: { type: "invalid_request_error", message } } },
  };

  bench.reset();
  bench.proxy.inject(rejection);
  expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
  expect(bench.proxy.requests).toHaveLength(2);

  // OMP remembers for the whole conversation that breakpoints were refused.
  await rpc.request({ type: "new_session" });
  bench.reset();
  const release = Promise.withResolvers<void>();
  const held = bench.proxy.inject({ ...rejection, delay: release.promise });
  const pending = rpc.prompt("Hello");
  while (held.fired === 0) await Bun.sleep(20);
  await omp.writeAgentFile(CONFIG, JSON.stringify({ ...saved, baseUrl: bench.proxy.url("team") }));
  release.resolve();
  const turn = await pending;
  expect(turn).toMatchObject({ status: "error", error: expect.stringContaining("Run /login or /cpa key") });
  expect(notices(turn)).toEqual([turn.error]);
  expect(turn.frames.filter(({ type }) => type.startsWith("auto_retry"))).toEqual([]);
  expect(bench.proxy.requests).toMatchObject([{ port: "main", client: { status: 400 } }]);
}, 120_000);

// OMP's Gemini adapter asks for the rest of a reply several times, whatever the error was.
test("a Gemini reply stopped between two parts names the reason once and is not repeated", async () => {
  const model = "acme/gem";
  await using bench = await startBench({
    channels: [{ kind: "gemini", models: [{ name: "gemini-test", alias: model }] }],
  });
  await using omp = await OmpProfile.create();
  await omp.writeAgentFile(CONFIG, JSON.stringify({ routeByModelFamily: true }));
  await signIn(omp, bench);
  const saved = JSON.parse((await omp.readAgentFile(CONFIG)) ?? "");
  await using rpc = await omp.rpc({ args: ["--model", `cliproxyapi/${model}`] });
  const candidate = { finishReason: "CONTINUATION", continuationToken: "token-1" };
  const event = { after: "text" as const, body: { candidates: [candidate] } };
  const { gemini } = bench.upstreams;

  bench.reset();
  gemini.enqueue({ text: "First, ", event }, { text: "second" });
  expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "First, second" });
  expect(bench.proxy.requests).toHaveLength(2);

  bench.reset();
  const release = Promise.withResolvers<void>();
  gemini.enqueue({ text: "First, ", stall: { after: "text", until: release.promise }, event });
  const pending = rpc.prompt("Hello");
  while (!gemini.requests[0]?.faults.includes("stall:text")) await Bun.sleep(20);
  await omp.writeAgentFile(CONFIG, JSON.stringify({ ...saved, baseUrl: bench.proxy.url("team") }));
  release.resolve();
  const turn = await pending;
  expect(turn).toMatchObject({ status: "error", error: expect.stringContaining("Run /login or /cpa key") });
  expect(notices(turn)).toEqual([turn.error]);
  expect(turn.frames.filter(({ type }) => type.startsWith("auto_retry"))).toEqual([]);
  expect(bench.proxy.requests).toMatchObject([{ port: "main", client: { status: 200 } }]);
}, 120_000);

test("a model whose ID is replaced in the OMP model settings is refused, and other models still work", async () => {
  await using bench = await startBench();
  await using omp = await OmpProfile.create();
  const override = { compat: { extraBody: { model: "acme/coder" } } };
  const providers = { cliproxyapi: { modelOverrides: { "acme/writer": override } } };
  await omp.writeAgentFile("models.yml", JSON.stringify({ providers }));
  await omp.writeAgentFile(CONFIG, JSON.stringify({ routeByModelFamily: true }));
  await signIn(omp, bench);
  await using rpc = await omp.rpc({ args: ["--model", "cliproxyapi/acme/writer"] });
  bench.reset();
  const turn = await rpc.prompt("Hello");
  expect(turn).toMatchObject({ status: "error", error: expect.stringContaining('Remove "model"') });
  expect(notices(turn)).toEqual([turn.error]);
  expect(turn.frames.filter(({ type }) => type.startsWith("auto_retry"))).toEqual([]);
  expect(bench.proxy.requests).toEqual([]);

  await rpc.request({ type: "set_model", provider: "cliproxyapi", modelId: "acme/coder" });
  expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
}, 120_000);
