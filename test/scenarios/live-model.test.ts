import { expect } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Bench, type Channel, type ChannelModel, startBench } from "../bench/index.ts";
import { ENHANCED_CATALOG } from "../bench/proxy.ts";
import type { MessageFacts } from "../bench/record.ts";
import type { Upstream } from "../bench/upstream.ts";
import { writePlugin } from "../drivers/fixtures.ts";
import type { OmpProfile, RpcSession } from "../drivers/index.ts";
import { type Scenario, scenario } from "../runner/scenario.ts";
import {
  calls,
  edit,
  formats,
  inference,
  notices,
  selections,
  signIn,
  toolsRun,
  WEBSOCKETS,
  wrapped,
} from "./support.ts";

// What a refresh changes for the model that is in use, and when.

const MODEL = "acme/coder";
const FALLBACK = "acme/writer";
/** The real CLIProxyAPI announces everything for this model, and passes level updates on to the upstream. */
const CHANNELS: Channel[] = [
  {
    kind: "codex",
    models: [{ name: "gpt-6.1-sol", alias: MODEL, "support-configuration-update": true }],
  },
  { kind: "chat", name: "moonshot", models: [{ name: "kimi-k2", alias: FALLBACK }] },
];
const CAPABILITIES = [
  "prefer_websockets",
  "supports_reasoning_effort_updates",
  "supports_openai_grammar_tools",
];
const UP_TO_DATE = "The model list is up to date. 2 models are available.";
const CHANGED = `CLIProxyAPI changed ${MODEL}. The change applies from the next message.`;
/** Time for anything OMP or the extension might still do. */
const SETTLE_MS = 1_500;

/** The level that the newest update in a request names. */
function update(body: unknown): string | null {
  const { input } = (body ?? {}) as { input?: { type?: string; reasoning?: { effort: string } }[] };
  const updates = Array.isArray(input) ? input.filter(({ type }) => type === "configuration_update") : [];
  return updates.at(-1)?.reasoning?.effort ?? null;
}

async function start(s: Scenario, settings: Record<string, unknown> = {}) {
  const bench = await s.use(
    startBench({ channels: CHANNELS, probe: ({ body }) => ({ update: update(body) }) }),
  );
  const omp = await s.omp({ settings: { [WEBSOCKETS]: true, ...settings } });
  await signIn(omp, bench);
  bench.reset();
  const note = join(omp.projectDir, "note.txt");
  await writeFile(note, "first\n");
  const rpc = await s.use(omp.rpc({ args: ["--model", `cliproxyapi/${MODEL}`] }));
  return { bench, omp, rpc, note: () => readFile(note, "utf8") };
}

/** From now on the model list announces none of the three capabilities. */
function withdraw(bench: Bench) {
  return bench.proxy.inject({
    path: ENHANCED_CATALOG,
    rewrite: (catalog) => {
      const row = catalog.models.find(({ slug }: { slug: string }) => slug === MODEL);
      expect(CAPABILITIES.map((name) => row[name])).toEqual([true, true, true]);
      for (const name of CAPABILITIES) row[name] = false;
      return catalog;
    },
  });
}

const setLevel = (rpc: RpcSession, level: string) => rpc.request({ type: "set_thinking_level", level });
const command = async (rpc: RpcSession, line: string) => notices((await rpc.prompt(line)).frames);

/** Every request for a reply in the form in which OMP sent it. */
const sent = (bench: Bench) =>
  inference(bench)
    .flatMap(({ messages, ...request }): (MessageFacts & { at: number; transport: string })[] =>
      messages
        ? messages.sent.map((message) => ({ ...message, transport: "WebSocket" }))
        : [{ ...request, transport: "SSE" }],
    )
    .sort((one, other) => one.at - other.at);

/** The upstream gets the complete conversation with every request, also over a WebSocket. */
const received = (bench: Bench) =>
  bench.upstreams.codex.requests.map((request) => ({
    format: formats(request).edit,
    level: request.body?.effort,
    update: request.probe.update,
    calls: calls(request),
  }));

/** What a cache can reuse, and a tool that has no native format. */
const fixed = (request: MessageFacts) => [
  request.body?.instructions,
  request.body?.cacheKey,
  formats(request).read,
];
function expectSamePrefix(bench: Bench) {
  const [first] = bench.upstreams.codex.requests;
  const expected = first ? fixed(first) : [];
  expect(expected).toEqual([expect.any(String), expect.any(String), "function"]);
  for (const request of [...sent(bench), ...bench.upstreams.codex.requests])
    expect(fixed(request)).toEqual(expected);
}

const native = (id: string) => [`custom_tool_call ${id}`, `custom_tool_call_output ${id}`];
const plain = (id: string) => [`function_call ${id}`, `function_call_output ${id}`];

scenario("D7", async (s) => {
  const { bench, omp, rpc, note } = await start(s);
  /** A message whose reply uses a tool, and one at another level. Three requests. */
  async function talk(id: string, isNative: boolean, line: string, levels: [string, string]) {
    bench.upstreams.codex.enqueue({ tools: [edit(bench, id, isNative, line)] });
    for (const level of levels) {
      await setLevel(rpc, level);
      expect(await rpc.prompt(`At ${level}`)).toMatchObject({ status: "completed", text: "OK" });
    }
  }
  /** The status without the time of the list. */
  const status = async () => {
    const [text = ""] = await command(rpc, "/cpa status");
    return text.split("\n").filter((line) => !line.startsWith("Model list: "));
  };

  await talk("edit-1", true, "second", ["low", "high"]);
  const before = await status();
  const withdrawn = withdraw(bench);
  expect((await command(rpc, "/cpa refresh")).sort()).toEqual([CHANGED, UP_TO_DATE]);
  expect(withdrawn.fired).toBe(1);
  const without = await status();
  expect(without.filter((line) => !before.includes(line))).toEqual([
    "Transport: SSE, because CLIProxyAPI does not announce WebSockets for this model",
    expect.stringMatching(/^Thinking level updates: off, /),
    expect.stringMatching(/^Native grammar tools: off, /),
  ]);
  await talk("edit-2", false, "third", ["high", "low"]);

  withdrawn[Symbol.dispose]();
  expect((await command(rpc, "/cpa refresh")).sort()).toEqual([CHANGED, UP_TO_DATE]);
  expect(await status()).toEqual(before);
  await talk("edit-3", true, "fourth", ["low", "high"]);

  const transports = ["WebSocket", "SSE", "WebSocket"].flatMap((name) => [name, name, name]);
  expect(sent(bench).map(({ transport }) => transport)).toEqual(transports);
  expect(sent(bench).map((request) => formats(request).edit)).toEqual(
    received(bench).map(({ format }) => format),
  );
  const on = { format: "custom", level: "low" };
  const off = { format: "function", update: null };
  const [one, two, three] = [native("edit-1"), plain("edit-2"), native("edit-3")];
  expect(received(bench)).toEqual([
    { ...on, update: null, calls: [] },
    { ...on, update: null, calls: one },
    { ...on, update: "high", calls: one },
    // The native call of before is a function call now, so that the conversation can go on.
    { ...off, level: "high", calls: plain("edit-1") },
    { ...off, level: "high", calls: [...plain("edit-1"), ...two] },
    { ...off, level: "low", calls: [...plain("edit-1"), ...two] },
    { ...on, update: "low", calls: [...one, ...two] },
    { ...on, update: "low", calls: [...one, ...two, ...three] },
    { ...on, update: "high", calls: [...one, ...two, ...three] },
  ]);
  expectSamePrefix(bench);
  expect(toolsRun(rpc.frames)).toEqual(["edit", "edit", "edit"]);
  expect(await note()).toBe("first\nfourth\nthird\nsecond\n");
  // Once for each change, and never again.
  expect(await selections(omp)).toHaveLength(3);
});

const state = (rpc: RpcSession) =>
  rpc.request<{ model: { id: string }; thinkingLevel?: string }>({ type: "get_state" });

scenario("D8", "without a change, OMP still returns from a fallback model by itself", async (s) => {
  const { bench, omp, rpc } = await start(s, {
    [WEBSOCKETS]: false,
    "retry.maxDelayMs": 1_000,
    "retry.fallbackChains": { [`cliproxyapi/${MODEL}`]: [`cliproxyapi/${FALLBACK}`] },
  });
  const asked = () => sent(bench).map(({ body }) => body?.model);
  await setLevel(rpc, "high");
  // OMP does not wait that long, but uses the fallback model until this time is over.
  const seconds = 4;
  bench.proxy.inject({
    ...{ method: "POST", times: 1, respond: { status: 503 } },
    headers: { "retry-after": String(seconds) },
  });
  const refused = Date.now();
  expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
  expect(bench.upstreams.chat.requests).toHaveLength(1);

  const before = [await state(rpc), await selections(omp)] as const;
  expect(before[0]).toMatchObject({ model: { id: FALLBACK }, thinkingLevel: "high" });
  expect(await command(rpc, "/cpa refresh")).toEqual([UP_TO_DATE]);
  expect(await state(rpc)).toMatchObject({ model: { id: FALLBACK }, thinkingLevel: "high" });
  expect(await selections(omp)).toEqual(before[1]);

  await Bun.sleep(refused + (seconds + 1) * 1_000 - Date.now());
  expect(await rpc.prompt("Go on")).toMatchObject({ status: "completed", text: "OK" });
  expect(asked()).toEqual([MODEL, FALLBACK, MODEL]);
  expect(received(bench)).toMatchObject([{ level: "high" }]);
  expect(await state(rpc)).toMatchObject({ model: { id: MODEL }, thinkingLevel: "high" });
});

scenario("D8", "during a reply, only what each request decides changes at once", async (s) => {
  const { bench, omp, rpc, note } = await start(s);
  await setLevel(rpc, "low");
  expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
  await setLevel(rpc, "high");
  const release = Promise.withResolvers<void>();
  bench.upstreams.codex.enqueue({
    tools: [edit(bench, "edit-1", true, "second")],
    stall: { after: "headers", until: release.promise },
  });
  const reply = rpc.prompt("Change the note");
  while (!bench.upstreams.codex.requests[1]?.faults.length) await Bun.sleep(10);
  const selected = await selections(omp);
  withdraw(bench);
  expect(await command(rpc, "/cpa refresh")).toEqual([UP_TO_DATE]);
  await Bun.sleep(SETTLE_MS);
  expect(bench.upstreams.codex.requests[1]?.outcome).toBe("pending");
  expect(await selections(omp)).toEqual(selected);

  release.resolve();
  expect(await reply).toMatchObject({ status: "completed", text: "OK" });
  await rpc.waitFor(({ message }) => message === CHANGED);
  expect(await rpc.prompt("Thanks")).toMatchObject({ status: "completed", text: "OK" });
  expect(sent(bench).map(({ transport }) => transport)).toEqual(["WebSocket", "WebSocket", "SSE", "SSE"]);
  expect(received(bench)).toEqual([
    { format: "custom", level: "low", update: null, calls: [] },
    { format: "custom", level: "low", update: "high", calls: [] },
    // The same reply goes on with the result of the tool, and still with the model that OMP selected before.
    { format: "function", level: "low", update: "high", calls: plain("edit-1") },
    { format: "function", level: "high", update: null, calls: plain("edit-1") },
  ]);
  expectSamePrefix(bench);
  expect(await selections(omp)).toEqual([...selected, `cliproxyapi/${MODEL}`]);
  expect(notices(rpc.frames)).toEqual([UP_TO_DATE, CHANGED]);
  expect(toolsRun(rpc.frames)).toEqual(["edit"]);
  expect(await note()).toBe("first\nsecond\n");
});

/** A command that OMP leaves running in the background until `finish` is called. Its result starts a turn. */
const BACKGROUND = {
  name: "bash",
  arguments: { command: "until [ -f done.txt ]; do sleep 0.1; done &", timeout: 120 },
};
const finish = (omp: OmpProfile) => writeFile(join(omp.projectDir, "done.txt"), "");

/** OMP in the terminal. Only there does a command in the background keep a reply open. */
async function open(
  s: Scenario,
  model: ChannelModel,
  {
    args = [],
    settings,
    plugin,
  }: { args?: string[]; settings?: Record<string, unknown>; plugin?: string } = {},
) {
  const bench = await s.use(startBench({ channels: [{ kind: "chat", name: "moonshot", models: [model] }] }));
  const omp = await s.omp({ settings });
  await signIn(omp, bench);
  bench.reset();
  if (plugin) {
    const path = await writePlugin(join(omp.root, "plugin"), "plugin", plugin);
    await omp.install({ kind: "directory", path });
  }
  const tui = await s.use(omp.tui({ args: ["--model", `cliproxyapi/${model.alias}`, ...args] }));
  return { bench, omp, tui, upstream: bench.upstreams.chat };
}

/** Resolves once the upstream has the request with this number and holds back its answer. */
async function stalled({ requests }: Upstream, number: number) {
  while (!requests[number - 1]?.faults.length) await Bun.sleep(10);
}

scenario("D8", "a request that OMP repeats by itself is part of the same reply", async (s) => {
  const model = { name: "unknown-model", alias: "acme/thinker", thinking: { levels: ["low", "high"] } };
  const { bench, omp, tui, upstream } = await open(s, model, {
    args: ["--thinking", "high"],
    settings: { "retry.maxRetries": 1, "retry.baseDelayMs": 5_000 },
  });
  const release = Promise.withResolvers<void>();
  // The request that fails starts with the result of the command, so OMP is idle before it repeats it.
  upstream.enqueue(
    { tools: [BACKGROUND] },
    { text: "It is running" },
    { status: 503 },
    { text: "The command is done", stall: { after: "headers", until: release.promise } },
  );
  await tui.submit("Hello");
  await tui.waitFor("It is running");
  await finish(omp);
  while (upstream.requests[2]?.status !== 503) await Bun.sleep(10);
  await tui.waitUntilGone("Working…");
  const selected = await selections(omp);

  const changed = bench.proxy.inject({
    path: ENHANCED_CATALOG,
    rewrite: ({ models, ...rest }) => ({
      ...rest,
      models: models.map((row: object) => ({ ...row, supported_reasoning_levels: [{ effort: "low" }] })),
    }),
  });
  const notice = "The thinking level changed from high to low.";
  const expectUnchanged = async () => {
    expect(tui.everShown(notice)).toBe(false);
    expect(await selections(omp)).toEqual(selected);
  };
  await tui.submit("/cpa refresh");
  await tui.waitFor("The model list is up to date.");
  expect(changed.fired).toBe(1);
  await Bun.sleep(1_000);
  // OMP is still waiting.
  expect(upstream.requests).toHaveLength(3);
  await expectUnchanged();
  await stalled(upstream, 4);
  await expectUnchanged();

  release.resolve();
  await tui.waitFor("The command is done");
  await tui.waitFor(wrapped(notice));
  upstream.enqueue({ text: "Last answer" });
  await tui.submit("Thanks");
  await tui.waitFor("Last answer");
  expect(upstream.requests.map(({ body }) => body?.effort)).toEqual(["high", "high", "high", "high", "low"]);
  expect(await selections(omp)).toEqual([...selected, "cliproxyapi/acme/thinker"]);
});

const WRITER = { name: "kimi-k2", alias: FALLBACK };
const RESPONSES = "/v1/responses";
const CHAT = "/v1/chat/completions";
const NOW_CHAT = `CLIProxyAPI changed ${FALLBACK}. The change applies from the next message. Its protocol is now OpenAI Chat Completions.`;
const paths = (bench: Bench) => inference(bench).map(({ path }) => path);

scenario("D8", "a new protocol applies at once while OMP only waits for background work", async (s) => {
  const { bench, omp, tui, upstream } = await open(s, WRITER);
  upstream.enqueue({ tools: [BACKGROUND] }, { text: "It is running" });
  await tui.submit("Hello");
  await tui.waitFor("It is running");
  await tui.waitUntilGone("Working…");
  await Bun.sleep(SETTLE_MS);
  const selected = await selections(omp);
  await tui.submit("/cpa routing on");
  await tui.waitFor(wrapped(NOW_CHAT));

  upstream.enqueue({ text: "Second answer" }, { text: "The command is done" });
  await tui.submit("In the meantime");
  await tui.waitFor("Second answer");
  await Bun.sleep(SETTLE_MS);
  // The command did run all the time.
  expect(paths(bench)).toEqual([RESPONSES, RESPONSES, CHAT]);
  await finish(omp);
  await tui.waitFor("The command is done");
  await Bun.sleep(SETTLE_MS);
  expect(paths(bench)).toEqual([RESPONSES, RESPONSES, CHAT, CHAT]);
  expect(await selections(omp)).toEqual([...selected, `cliproxyapi/${FALLBACK}`]);
  expect(tui.everShown("so nothing was sent")).toBe(false);
});

scenario("D8", "a result that is already there when a reply ends finds the new protocol", async (s) => {
  // Another extension takes its time after the reply, and the command ends meanwhile. OMP tells extensions
  // about the end of the reply only after that, when it is about to start the turn with the result.
  const { bench, omp, tui, upstream } = await open(s, WRITER, {
    plugin: `
      import { appendFileSync, writeFileSync } from "node:fs";
      import { dirname, join } from "node:path";
      const root = dirname(import.meta.dir);
      const note = (type, more) =>
        appendFileSync(join(root, "events.jsonl"), JSON.stringify({ type, at: Date.now(), ...more }) + "\\n");
      export default (pi) => {
        pi.on("message_end", async ({ message }) => {
          if (message.role !== "assistant" || !JSON.stringify(message.content).includes("It is running")) return;
          writeFileSync(join(root, "project", "done.txt"), "");
          await new Promise((resolve) => setTimeout(resolve, 1_500));
        });
        pi.on("agent_start", () => note("start"));
        pi.on("agent_end", ({ awaitingAsyncWork }) => note("end", { awaitingAsyncWork }));
      };`,
  });
  const release = Promise.withResolvers<void>();
  upstream.enqueue(
    { tools: [BACKGROUND] },
    { text: "It is running", stall: { after: "headers", until: release.promise } },
    { text: "The command is done" },
  );
  await tui.submit("Hello");
  await stalled(upstream, 2);
  const selected = await selections(omp);
  await tui.submit("/cpa routing on");
  await tui.waitFor("Using OpenAI Chat Completions: 1 model");
  await Bun.sleep(SETTLE_MS);
  expect(await selections(omp)).toEqual(selected);

  release.resolve();
  await tui.waitFor("The command is done");
  await Bun.sleep(SETTLE_MS);
  expect(paths(bench)).toEqual([RESPONSES, RESPONSES, CHAT]);
  expect(await selections(omp)).toEqual([...selected, `cliproxyapi/${FALLBACK}`]);
  expect(tui.everShown(NOW_CHAT)).toBe(true);
  expect(tui.everShown("so nothing was sent")).toBe(false);
  // OMP holds a result back for a second, so this one was there before the pause was announced.
  const lines = (await readFile(join(omp.root, "events.jsonl"), "utf8")).trim().split("\n");
  const [, pause, next] = lines.map((line) => JSON.parse(line));
  expect([pause, next]).toMatchObject([{ type: "end", awaitingAsyncWork: true }, { type: "start" }]);
  expect(next.at - pause.at).toBeLessThan(900);
});
