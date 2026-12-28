import { expect } from "bun:test";
import { join } from "node:path";
import { type Bench, type Channel, startBench } from "../bench/index.ts";
import { ENHANCED_CATALOG } from "../bench/proxy.ts";
import type { Labels } from "../bench/record.ts";
import type { RpcFrame, RpcSession } from "../drivers/rpc.ts";
import { scenario } from "../runner/scenario.ts";
import { signIn } from "./support.ts";

const select = (id: string) => ["--model", `cliproxyapi/${id}`];

const notices = (frames: RpcFrame[]) =>
  frames.filter(({ method }) => method === "notify").map(({ message }) => String(message));

/** What `/cpa` says about one subject. */
async function status(rpc: RpcSession, label: string): Promise<string | undefined> {
  const [text = ""] = notices((await rpc.prompt("/cpa")).frames);
  return text.split("\n").find((line) => line.startsWith(`${label}: `));
}

// Names and owners that suggest other protocols.
const SUGGESTIVE: Channel[] = [
  { kind: "codex", models: [{ name: "gpt-5.5", alias: "gpt-5.5" }] },
  { kind: "chat", name: "anthropic", models: [{ name: "a", alias: "claude-sonnet-5-5" }] },
  { kind: "chat", name: "google", models: [{ name: "b", alias: "gemini-3-pro" }] },
  { kind: "chat", name: "antigravity", models: [{ name: "c", alias: "team/gemini-3-flash" }] },
  { kind: "chat", name: "moonshot", models: [{ name: "d", alias: "moonshotai/kimi-k2" }] },
];

for (const mount of ["", "/team", "/team/v1"]) {
  scenario("R1", `service root ${mount || "without a prefix"}`, async (s) => {
    const bench = await s.use(startBench({ channels: SUGGESTIVE, ports: [{ name: "root", mount }] }));
    const omp = await s.omp();
    await signIn(omp, bench, "root");
    // A new list, so that everything a conversation needs is asked for once more. The address was only
    // guessed during the sign-in, so from here on every path has to be right.
    await omp.forgetModels();
    expect(bench.proxy.requests.every(({ path }) => path.endsWith("/v1/models?client_version=pi"))).toBe(
      true,
    );
    bench.reset();

    const models = SUGGESTIVE.flatMap((channel) => channel.models.map(({ alias }) => alias));
    await using rpc = await omp.rpc({ args: select("gpt-5.5") });
    for (const modelId of models) {
      await rpc.request({ type: "set_model", provider: "cliproxyapi", modelId });
      expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
    }
    const seen = bench.proxy.requests.map(({ method, path, body, keys, client }) => ({
      ...{ method, path, model: body?.model, keys, status: client.status },
    }));
    const common = { keys: { authorization: "primary" }, status: 200 };
    expect(seen).toEqual([
      { ...common, method: "GET", path: `${mount}/v1/models?client_version=pi`, model: undefined },
      ...models.map((model) => ({ ...common, method: "POST", path: `${mount}/v1/responses`, model })),
    ]);
  });
}

scenario("R1", "text appears while the model is still writing", async (s) => {
  const bench = await s.use(startBench());
  const omp = await s.omp();
  await signIn(omp, bench);
  await using tui = await omp.tui({ args: select("acme/coder") });
  const release = Promise.withResolvers<void>();
  bench.upstreams.codex.enqueue({
    text: "FirstPart.SecondPart",
    stall: { after: "first-text", until: release.promise },
  });
  await tui.submit("Hello");
  await tui.waitFor("FirstPart");
  expect(tui.screen()).not.toContain("SecondPart");
  release.resolve();
  await tui.waitFor("SecondPart");
});

/** Where the two parts of the system instructions of a request are, for example `developer:A developer:B`. */
function placement(body: unknown): string {
  const { instructions, input, messages } = body as Record<string, unknown>;
  const letters = (value: unknown) =>
    [...(JSON.stringify(value) ?? "").matchAll(/SEGMENT-([AB])/g)].map(([, letter]) => letter).join("");
  const items = [input, messages].filter(Array.isArray).flat() as { role?: string; content?: unknown }[];
  return [
    { role: "instructions", content: instructions },
    ...items, //
  ]
    .map(({ role, content }) => [role, letters(content)])
    .filter(([, found]) => found)
    .map((part) => part.join(":"))
    .join(" ");
}

scenario("O1", async (s) => {
  const codex = ["gpt-6.3-astra", "gpt-6.1-sol", "gpt-5.5"];
  const bench = await s.use(
    startBench({
      channels: [
        {
          kind: "codex",
          models: [
            ...codex.map((name) => ({ name, alias: name })),
            { name: "gpt-6.3-astra", alias: "team/gpt-6.3-astra" },
            { name: "gpt-6.3-astra", alias: "fast-coder" },
          ],
        },
        {
          kind: "chat",
          name: "anthropic",
          models: [
            { name: "a", alias: "claude-sonnet-5-5" },
            { name: "b", alias: "plain-alias" },
            { name: "c", alias: "strict/gpt-6.3-astra" },
          ],
        },
      ],
      probe: ({ body }) => ({ placement: body ? placement(body) : "" }),
    }),
  );
  // An ordinary compatible service that does not know the developer role.
  bench.upstreams.chat.respond(({ body }) =>
    body.messages.some(({ role }: { role: string }) => role === "developer") ? { status: 422 } : {},
  );
  const updates: Record<string, unknown> = {};
  const seen = bench.proxy.inject({
    path: ENHANCED_CATALOG,
    rewrite: (catalog) => {
      for (const { slug, supports_reasoning_effort_updates } of catalog.models) {
        updates[slug] = supports_reasoning_effort_updates;
      }
      return catalog;
    },
  });
  const omp = await s.omp({ settings: { "retry.enabled": false } });
  await signIn(omp, bench);
  expect(seen.fired).toBe(1);
  // The flag alone must not switch developer messages on.
  expect(updates).toMatchObject({ "gpt-6.1-sol": true, "fast-coder": true });

  const segments = ["--system-prompt", "SEGMENT-A", "--append-system-prompt", "SEGMENT-B"];
  await using rpc = await omp.rpc({ args: [...select("gpt-5.5"), ...segments] });
  const DEVELOPER = { placement: "developer:A developer:B" };
  const FIELD = { placement: "instructions:AB" };
  for (const [modelId, sent, received] of [
    ["gpt-6.3-astra", DEVELOPER, DEVELOPER],
    ["team/gpt-6.3-astra", DEVELOPER, DEVELOPER],
    ["gpt-6.1-sol", FIELD, FIELD],
    ["fast-coder", FIELD, FIELD],
    ["gpt-5.5", FIELD, FIELD],
    ["claude-sonnet-5-5", FIELD, { placement: "system:AB" }],
    ["plain-alias", FIELD, { placement: "system:AB" }],
  ] as const) {
    bench.proxy.requests.length = 0;
    for (const { requests } of Object.values(bench.upstreams)) requests.length = 0;
    await rpc.request({ type: "new_session" });
    await rpc.request({ type: "set_model", provider: "cliproxyapi", modelId });
    expect([modelId, await rpc.prompt("Hello")]).toMatchObject([
      modelId,
      { status: "completed", text: "OK" },
    ]);
    expect(bench.proxy.requests).toMatchObject([{ probe: sent, client: { status: 200 } }]);
    // Developer messages come before everything else.
    const roles = bench.proxy.requests[0]?.body?.turns.map(({ role }) => role) ?? [];
    expect(roles.indexOf("user")).toBe(roles.lastIndexOf("developer") + 1);
    const requests = Object.values(bench.upstreams).flatMap((upstream) => upstream.requests);
    expect([modelId, requests.map(({ probe }) => probe)]).toEqual([modelId, [received]]);
    expect(await status(rpc, "Developer instructions")).toContain(sent === DEVELOPER ? ": on," : ": off,");
  }

  // Control: the compatible service does refuse developer messages, which OMP sends for a name it knows.
  await rpc.request({ type: "set_model", provider: "cliproxyapi", modelId: "strict/gpt-6.3-astra" });
  expect(await rpc.prompt("Hello")).toMatchObject({ status: "error", error: expect.stringContaining("422") });
});

const digest = (labels: Labels, body: unknown) => ({
  tools: labels.of("tools", JSON.stringify((body as { tools?: unknown } | undefined)?.tools ?? null)),
});

for (const [name, launch, expected] of [
  ["by default the key is the session", {}, "session"],
  ["a key chosen in OMP is kept", { args: ["--prompt-cache-key", "chosen-by-the-user"] }, "chosen"],
  ["caching turned off", { settings: { "providers.cacheRetention": "none" } }, null],
] as const) {
  scenario("O2", name, async (s) => {
    const bench = await s.use(startBench({ probe: ({ body }, labels) => digest(labels, body) }));
    const { settings = {}, args = [] } = launch as { settings?: object; args?: string[] };
    const omp = await s.omp({ settings: { ...settings } });
    await signIn(omp, bench);
    await Bun.write(join(omp.projectDir, "note.txt"), "A note");
    bench.proxy.requests.length = 0;

    await using rpc = await omp.rpc({ args: [...select("acme/coder"), ...args] });
    const { sessionId } = await rpc.request<{ sessionId: string }>({ type: "get_state" });
    bench.labels.name(sessionId, "session");
    bench.labels.name("chosen-by-the-user", "chosen");
    bench.upstreams.codex.enqueue({ tools: [{ name: "read", arguments: { path: "note.txt" } }] });
    const first = await rpc.prompt("Read note.txt");
    expect(first).toMatchObject({ status: "completed", text: "OK" });
    expect(first.frames.filter(({ type }) => type === "tool_execution_end")).toMatchObject([
      { toolName: "read", isError: false },
    ]);
    expect(await rpc.prompt("Thanks")).toMatchObject({ status: "completed", text: "OK" });

    const sent = bench.proxy.requests;
    expect(sent.map(({ body }) => body?.cacheKey)).toEqual([expected, expected, expected]);
    for (const { body } of sent) expect(body?.fields.includes("prompt_cache_key")).toBe(expected !== null);
    // What a cache can reuse stays the same: instructions, tools, and the history before the new part.
    expect(new Set(sent.map(({ body }) => body?.instructions)).size).toBe(1);
    expect(new Set(sent.map(({ probe }) => probe.tools)).size).toBe(1);
    const [one = [], two = [], three = []] = sent.map(({ body }) => body?.turns);
    expect(two.slice(0, one.length)).toEqual(one);
    expect(three.slice(0, two.length)).toEqual(two);
    const [called] = two.filter(({ kind }) => kind === "function_call");
    expect(two.at(-1)).toEqual({ kind: "function_call_output", call: called?.call });

    expect(await status(rpc, "Prompt cache")).toEndWith(
      expected ? ": on" : ": off, as chosen in the OMP settings",
    );
  });
}

const countRequests = ({ proxy, upstreams }: Bench) =>
  [proxy, ...Object.values(upstreams)].reduce((count, { requests }) => count + requests.length, 0);

scenario("A2", async (s) => {
  // OMP offers its own image generation only for models it recognizes by name.
  const bench = await s.use(
    startBench({ channels: [{ kind: "codex", models: [{ name: "gpt-5.5", alias: "gpt-5.5" }] }] }),
  );
  const omp = await s.omp({ settings: { "generate_image.enabled": true } });
  await signIn(omp, bench);
  await using rpc = await omp.rpc({ args: select("gpt-5.5") });
  bench.reset();
  let before = 0;
  bench.upstreams.codex.respond(({ body }) => {
    if (JSON.stringify(body.input).includes("function_call_output")) return {};
    before = countRequests(bench);
    return { tools: [{ name: "generate_image", arguments: { subject: "a cat" } }] };
  });
  const { status, frames } = await rpc.prompt("Draw a cat");
  expect(status).toBe("completed");
  const refusal = expect.stringContaining("omp-cliproxyapi does not support image generation");
  expect(notices(frames)).toEqual([refusal]);
  expect(frames.filter(({ type }) => type === "tool_execution_end")).toMatchObject([
    { toolName: "generate_image", isError: true, result: { content: [{ type: "text", text: refusal }] } },
  ]);
  // The message and the result of the tool, each seen by the proxy and the upstream. Nothing in between.
  expect(before).toBe(2);
  expect(countRequests(bench)).toBe(4);
});
