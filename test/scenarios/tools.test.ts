import { expect } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Bench, type Channel, startBench } from "../bench/index.ts";
import { ENHANCED_CATALOG } from "../bench/proxy.ts";
import type { Reply, ToolCall, UpstreamRecord } from "../bench/upstream.ts";
import type { RpcFrame, RpcSession } from "../drivers/rpc.ts";
import { type Scenario, scenario } from "../runner/scenario.ts";
import { signIn } from "./support.ts";

const NATIVE = "acme/native";
const PLAIN = "acme/plain";
// CLIProxyAPI announces native tools for the first upstream name, but not for one it does not know.
const CHANNELS: Channel[] = [
  {
    kind: "codex",
    models: [
      { name: "gpt-6.1-sol", alias: NATIVE },
      { name: "some-other-model", alias: PLAIN },
    ],
  },
];

const OTHER_TEXT = "Text of the other file";

/** IDs of the calls whose result contains the text of the other file. */
function readers(body: unknown): string {
  const { input } = (body ?? {}) as { input?: { type?: string; call_id?: string }[] };
  return (Array.isArray(input) ? input : [])
    .filter((item) => item.type?.endsWith("_output") && JSON.stringify(item).includes(OTHER_TEXT))
    .map((item) => item.call_id)
    .join(" ");
}

async function start(s: Scenario) {
  const bench = await s.use(
    startBench({ channels: CHANNELS, probe: ({ body }) => ({ readers: readers(body) }) }),
  );
  const announced: Record<string, unknown> = {};
  bench.proxy.inject({
    path: ENHANCED_CATALOG,
    rewrite: (catalog) => {
      for (const { slug, supports_openai_grammar_tools } of catalog.models)
        announced[slug] = supports_openai_grammar_tools;
      return catalog;
    },
  });
  const omp = await s.omp();
  await signIn(omp, bench);
  expect(announced).toMatchObject({ [NATIVE]: true, [PLAIN]: false });
  bench.reset();
  const file = (name: string) => join(omp.projectDir, name);
  await writeFile(file("note.txt"), "first\n");
  await writeFile(file("other.txt"), `${OTHER_TEXT}\n`);
  return { bench, omp, content: (name: string) => readFile(file(name), "utf8").catch(() => undefined) };
}

const use = (model: string) => ({ args: ["--model", `cliproxyapi/${model}`] });

/** A call of OMP's edit tool, which has a grammar. Running it twice would add the line twice. */
function edit(bench: Bench, id: string, native: boolean, line: string): ToolCall {
  bench.labels.name(id, id);
  const input = ["@@:open note.txt", "@@:find", "first", "@@:after", line].join("\n");
  return { id, name: "edit", ...(native ? { input } : { arguments: { input } }) };
}

/** A call of a tool without a grammar. */
function read(bench: Bench, id: string): ToolCall {
  bench.labels.name(id, id);
  return { id, name: "read", arguments: { path: "other.txt" } };
}

/** Tools that ran. OMP also reports calls that it drops, and marks their results as not executed. */
function run(frames: RpcFrame[]): string[] {
  const dropped = frames
    .filter(({ result }) => (result as { details?: { executed?: boolean } })?.details?.executed === false)
    .map(({ toolCallId }) => toolCallId);
  return frames
    .filter(({ type, toolCallId }) => type === "tool_execution_start" && !dropped.includes(toolCallId))
    .map(({ toolName }) => String(toolName))
    .sort();
}

/** Calls and results of the conversation in every request, in order. */
const history = ({ requests }: Pick<Bench["proxy"], "requests">) =>
  requests.map(({ body }) =>
    (body?.turns ?? []).filter(({ call }) => call).map(({ kind, call }) => `${kind} ${call}`),
  );

/** How each request offers the two tools. */
const offers = ({ requests }: { requests: Pick<Bench["proxy"]["requests"][number], "body">[] }) =>
  requests.map(({ body }) =>
    Object.fromEntries(
      (body?.tools ?? []).flatMap(({ type, name }) =>
        name === "edit" || name === "read" ? [[name, type]] : [],
      ),
    ),
  );

for (const [name, model, native, format, state] of [
  ["announced", NATIVE, true, "custom", "on"],
  ["not announced", PLAIN, false, "function", "off"],
] as const) {
  scenario("O4", `native grammar tools are ${name}`, async (s) => {
    const { bench, omp, content } = await start(s);
    await using rpc = await omp.rpc(use(model));
    bench.upstreams.codex.enqueue({
      tools: [edit(bench, "edit-1", native, "second"), read(bench, "read-1")],
    });
    const first = await rpc.prompt("Change the note and read the other file");
    expect(first).toMatchObject({ status: "completed", text: "OK" });
    expect(run(first.frames)).toEqual(["edit", "read"]);
    const ends = first.frames.filter(({ type }) => type === "tool_execution_end");
    expect(ends.map(({ isError }) => isError)).toEqual([false, false]);
    expect(await content("note.txt")).toBe("first\nsecond\n");

    // The results stay part of the conversation and nothing runs again.
    const next = await rpc.prompt("Thanks");
    expect(next).toMatchObject({ status: "completed", text: "OK" });
    expect(run(next.frames)).toEqual([]);
    expect(await content("note.txt")).toBe("first\nsecond\n");

    const call = native ? "custom_tool_call" : "function_call";
    const exchanged = [`${call} edit-1`, "function_call read-1", `${call}_output edit-1`];
    const complete = [...exchanged, "function_call_output read-1"];
    // The same on both sides of CLIProxyAPI.
    for (const receiver of [bench.proxy, bench.upstreams.codex]) {
      const offer = { edit: format, read: "function" };
      expect(offers(receiver)).toEqual([offer, offer, offer]);
      expect(receiver.requests.map(({ probe }) => probe.readers)).toEqual(["", "read-1", "read-1"]);
    }
    expect(history(bench.proxy)).toEqual([[], complete, complete]);
    for (const { body } of bench.proxy.requests) {
      expect(body?.fields).not.toContain("parallel_tool_calls");
      expect(body?.turns.map(({ kind }) => kind)).not.toContain("additional_tools");
    }

    const { frames } = await rpc.prompt("/cpa");
    const status = String(frames.find(({ method }) => method === "notify")?.message);
    expect(status).toContain(`\nNative grammar tools: ${state}, `);
    expect(bench.proxy.requests).toHaveLength(3);
  });
}

scenario("O4", "results stay usable when the next model takes the other format", async (s) => {
  const { bench, omp, content } = await start(s);
  await using rpc = await omp.rpc(use(NATIVE));
  const select = (modelId: string) => rpc.request({ type: "set_model", provider: "cliproxyapi", modelId });

  bench.upstreams.codex.enqueue({ tools: [edit(bench, "edit-1", true, "second")] });
  expect(run((await rpc.prompt("Change the note")).frames)).toEqual(["edit"]);
  await select(PLAIN);
  bench.upstreams.codex.enqueue({ tools: [edit(bench, "edit-2", false, "third")] });
  expect(run((await rpc.prompt("Once more")).frames)).toEqual(["edit"]);
  await select(NATIVE);
  const last = await rpc.prompt("Thanks");
  expect(last).toMatchObject({ status: "completed", text: "OK" });
  expect(run(last.frames)).toEqual([]);
  expect(await content("note.txt")).toBe("first\nthird\nsecond\n");

  const [native, plain] = [{ edit: "custom" }, { edit: "function" }];
  expect(offers(bench.proxy)).toMatchObject([native, native, plain, plain, native]);
  const nativeFirst = ["custom_tool_call edit-1", "custom_tool_call_output edit-1"];
  const plainFirst = ["function_call edit-1", "function_call_output edit-1"];
  const second = ["function_call edit-2", "function_call_output edit-2"];
  expect(history(bench.proxy)).toEqual([
    [],
    nativeFirst,
    // A model without native tools must not see any, not even in the history.
    plainFirst,
    [...plainFirst, ...second],
    [...nativeFirst, ...second],
  ]);
});

/** OMP decides after a turn whether to send anything else. It would arrive within this time. */
const SETTLE_MS = 1_500;
const never = new Promise<void>(() => {});

/** Resolves once the upstream holds back the rest of its answer to the request with this number. */
async function stalled(bench: Bench, number: number) {
  while (!bench.upstreams.codex.requests[number - 1]?.faults.length) await Bun.sleep(10);
}

/** Resolves once OMP has passed on an update of this kind. */
const update = (rpc: RpcSession, kind: string) =>
  rpc.waitFor(
    ({ type, assistantMessageEvent }) =>
      type === "message_update" && (assistantMessageEvent as { type?: string } | undefined)?.type === kind,
  );

/** Leaves a line behind every time it runs, then takes much longer than the test. */
function slow(bench: Bench): ToolCall {
  bench.labels.name("bash-1", "bash-1");
  return { id: "bash-1", name: "bash", arguments: { command: "echo run >> runs.txt; sleep 60" } };
}

interface Conversation {
  bench: Bench;
  rpc: RpcSession;
  content(name: string): Promise<string | undefined>;
}

interface Cancellation {
  replies(bench: Bench): Reply[];
  /** Resolves when it is time to cancel. */
  moment(conversation: Conversation): Promise<unknown>;
  /** What became of every request, as the upstream sees it. */
  outcomes: UpstreamRecord["outcome"][];
  /** Tools that ran. */
  ran: string[];
  /** What they wrote. */
  files?: { "note.txt"?: string; "runs.txt"?: string };
}

const CANCELLATIONS: Record<string, Cancellation> = {
  "before the first text": {
    replies: () => [{ stall: { after: "headers", until: never } }],
    moment: ({ bench }) => stalled(bench, 1),
    outcomes: ["caller-closed"],
    ran: [],
  },
  "after some text": {
    replies: () => [{ text: "FirstPart.SecondPart", stall: { after: "first-text", until: never } }],
    moment: ({ rpc }) => update(rpc, "text_delta"),
    outcomes: ["caller-closed"],
    ran: [],
  },
  "after a complete tool call, before the reply ends": {
    replies: (bench) => [
      { tools: [edit(bench, "edit-1", true, "second")], stall: { after: "tools", until: never } },
    ],
    moment: ({ rpc }) => update(rpc, "toolcall_end"),
    outcomes: ["caller-closed"],
    ran: [],
  },
  "while the tool runs": {
    replies: (bench) => [{ tools: [slow(bench)] }],
    moment: async ({ content }) => {
      while (!(await content("runs.txt"))) await Bun.sleep(10);
    },
    outcomes: ["complete"],
    ran: ["bash"],
    files: { "runs.txt": "run\n" },
  },
  "after the result of the tool was sent": {
    replies: (bench) => [
      { tools: [edit(bench, "edit-1", true, "second")] },
      { stall: { after: "headers", until: never } },
    ],
    moment: ({ bench }) => stalled(bench, 2),
    outcomes: ["complete", "caller-closed"],
    ran: ["edit"],
    files: { "note.txt": "first\nsecond\n" },
  },
};

for (const [name, { replies, moment, outcomes, ran, files }] of Object.entries(CANCELLATIONS)) {
  // OMP's own retries stay on, because a cancelled request must not be repeated by them either.
  scenario("B5", `cancelled ${name}`, async (s) => {
    const { bench, omp, content } = await start(s);
    await using rpc = await omp.rpc(use(NATIVE));
    const written = async () => ({
      "note.txt": await content("note.txt"),
      "runs.txt": await content("runs.txt"),
    });
    const expected = { "note.txt": "first\n", "runs.txt": undefined, ...files };
    bench.upstreams.codex.enqueue(...replies(bench));
    const turn = rpc.prompt("Hello");
    await moment({ bench, rpc, content });
    // Up to here the upstream still waits, so what ends its last request is the cancellation.
    const before = bench.upstreams.codex.requests.map(({ outcome }) => outcome);
    expect(before).toEqual(outcomes.map((outcome) => (outcome === "complete" ? outcome : "pending")));

    await rpc.request({ type: "abort" });
    const { status, frames } = await turn;
    expect(status).toBe("aborted");
    const last = frames.findLast(
      ({ type, message }) => type === "message_end" && (message as { role: string }).role === "assistant",
    );
    expect(last?.message).toMatchObject({ stopReason: "aborted", errorMessage: "Interrupted by user" });
    await Bun.sleep(SETTLE_MS);
    expect(bench.upstreams.codex.requests.map(({ outcome }) => outcome)).toEqual(outcomes);
    expect(bench.proxy.requests.map(({ client }) => client.outcome)).toEqual(
      outcomes.map((outcome) => (outcome === "complete" ? outcome : "closed")),
    );
    expect(run(rpc.frames)).toEqual(ran);
    expect(await written()).toEqual(expected);
    expect(
      rpc.frames.filter(({ type, method }) => method === "notify" || type === "extension_error"),
    ).toEqual([]);

    // The conversation goes on with one request, and what was cancelled does not run after all.
    const next = await rpc.prompt("Go on");
    expect(next).toMatchObject({ status: "completed", text: "OK" });
    await Bun.sleep(SETTLE_MS);
    expect(bench.proxy.requests).toHaveLength(outcomes.length + 1);
    expect(run(rpc.frames)).toEqual(ran);
    expect(await written()).toEqual(expected);
  });
}

/** On the screen as long as OMP is busy with a message. */
const WORKING = "Working…";

scenario("B5", "Escape ends the work on the screen", async (s) => {
  const { bench, omp, content } = await start(s);
  await using tui = await omp.tui(use(NATIVE));
  /** What became of every request, once none is open any more. */
  async function outcomes() {
    const { requests } = bench.upstreams.codex;
    while (requests.some(({ outcome }) => outcome === "pending")) await Bun.sleep(10);
    return requests.map(({ outcome }) => outcome);
  }

  // OMP puts a message that got no answer back into the composer.
  bench.upstreams.codex.enqueue({ stall: { after: "headers", until: never } });
  await tui.submit("Hello");
  await stalled(bench, 1);
  await tui.waitFor(WORKING);
  tui.press("escape");
  await tui.waitUntilGone(WORKING);
  await tui.waitFor("╰─ Hello");
  expect(await outcomes()).toEqual(["caller-closed"]);

  // It keeps what has arrived of an answer, and stops working on it.
  bench.upstreams.codex.enqueue({
    text: "FirstPart.SecondPart",
    stall: { after: "first-text", until: never },
  });
  tui.press("enter");
  await tui.waitFor("FirstPart");
  await tui.waitFor(WORKING);
  tui.press("escape");
  await tui.waitUntilGone(WORKING);
  expect(tui.screen()).toContain("FirstPart");
  expect(tui.screen()).not.toContain("SecondPart");
  expect(await outcomes()).toEqual(["caller-closed", "caller-closed"]);

  // A running tool ends and is marked.
  bench.upstreams.codex.enqueue({ tools: [slow(bench)] });
  await tui.submit("Run it");
  while (!(await content("runs.txt"))) await Bun.sleep(10);
  await tui.waitFor(WORKING);
  tui.press("escape");
  await tui.waitUntilGone(WORKING);
  await tui.waitFor("[aborted]");

  bench.upstreams.codex.enqueue({ text: "Still here" });
  await tui.submit("Thanks");
  await tui.waitFor("Still here");
  expect(await outcomes()).toEqual(["caller-closed", "caller-closed", "complete", "complete"]);
  expect(await content("runs.txt")).toBe("run\n");
});
