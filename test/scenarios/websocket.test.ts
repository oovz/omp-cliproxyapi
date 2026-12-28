import { expect } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type Bench, startBench } from "../bench/index.ts";
import type { MessageCut } from "../bench/proxy.ts";
import type { Reply } from "../bench/upstream.ts";
import type { RpcFrame, RpcSession } from "../drivers/index.ts";
import { type Scenario, scenario } from "../runner/scenario.ts";
import {
  attempts,
  inference,
  KEEP,
  KEY_QUESTION,
  NEW,
  notices,
  ompLogin,
  toolsRun,
  WEBSOCKETS,
  WHICH_KEY,
} from "./support.ts";

// What happens to a conversation whose WebSocket breaks or whose connection changes. The real CLIProxyAPI
// announces WebSockets for this model.

const MODEL = "acme/coder";
/** OMP decides after a turn whether to send anything else. It would arrive within this time. */
const SETTLE_MS = 1_500;
const CLOSED = "OpenAI responses stream closed before a terminal response event was received";

/** A second path of the first port leads to the same service, so that this path has a usable parent. */
const PORTS = [
  { name: "main", mount: "", nested: "/deep" },
  { name: "team", mount: "/team/v1" },
];
const CHILD = (bench: Bench) => `${bench.proxy.url("main")}/deep`;

const TEXT = "FirstPart.SecondPart";
const ARRIVED = "FirstPart.";
/** Leaves a line behind every time it runs. What it prints is not part of the command. */
const TOOL = {
  ...{ id: "bash-1", name: "bash" },
  arguments: { command: "echo run >> runs.txt; printf 'Result%s' FromTool" },
};
const RESULT = "ResultFromTool";
const turnText = (number: number) => `Turn${number} `.repeat(300);

/** How often texts of the conversation occur in a request. */
function texts({ body }: { body: unknown }) {
  const all = JSON.stringify(body) ?? "";
  const count = (text: string) => all.split(text).length - 1;
  return {
    arrived: count(ARRIVED),
    lost: count("SecondPart"),
    result: count(RESULT),
    old: [1, 2, 3].reduce((sum, number) => sum + count(`Turn${number} `), 0),
    summary: count("ShortSummary"),
  };
}

interface Options {
  settings?: Record<string, unknown>;
  modelOverrides?: object;
  /** The address to sign in with, by default that of the first port. */
  address?(bench: Bench): string;
}

/** OMP in a conversation, and the bench without records of the sign-in. */
async function start(s: Scenario, { settings, modelOverrides, address }: Options = {}) {
  const bench = await s.use(startBench({ ports: PORTS, probe: texts }));
  bench.labels.name(TOOL.id, TOOL.id);
  const omp = await s.omp({ settings: { [WEBSOCKETS]: true, "retry.enabled": false, ...settings } });
  if (modelOverrides) {
    const providers = { cliproxyapi: { modelOverrides } };
    await omp.writeAgentFile("models.yml", JSON.stringify({ providers }));
  }
  const root = address?.(bench) ?? bench.proxy.url("main");
  expect((await ompLogin(omp, root, bench.keys.primary)).exitCode).toBe(0);
  bench.reset();
  const rpc = await s.use(omp.rpc({ args: ["--model", `cliproxyapi/${MODEL}`] }));
  const runs = () => readFile(join(omp.projectDir, "runs.txt"), "utf8").catch(() => "");
  return { bench, rpc, runs };
}

const completed = { status: "completed", text: "OK" };
const sockets = (bench: Bench) => bench.proxy.requests.filter(({ upgrade }) => upgrade);
const posts = (bench: Bench) => bench.proxy.requests.filter(({ method }) => method === "POST");
/** How many requests went over each WebSocket. */
const asked = (bench: Bench) => sockets(bench).map(({ messages }) => messages?.sent.length ?? 0);

/** Resolves once the upstream has the request with this number and holds back its answer. */
async function stalled(bench: Bench, number: number) {
  while (!bench.upstreams.codex.requests[number - 1]?.faults.length) await Bun.sleep(10);
}

interface Break {
  replies: Reply[];
  /** The exchange in which it breaks. The first one is an ordinary message before it. */
  exchange: number;
  after: string;
  /** The whole text that the user got of the broken reply. */
  text?: string;
  ran?: string[];
  /** Calls and results in the next request. */
  history?: string[];
  /** Texts in the next request. */
  kept?: { arrived?: number; result?: number };
}

const CALL_AND_RESULT = [`function_call ${TOOL.id}`, `function_call_output ${TOOL.id}`];

const BREAKS: Record<string, Break> = {
  "before anything arrived": {
    replies: [{ stall: { after: "headers", until: new Promise(() => {}) } }],
    ...{ exchange: 2, after: "response.create" },
  },
  "before the first text": { replies: [{ text: TEXT }], exchange: 2, after: "response.created" },
  "after some text": {
    replies: [{ text: TEXT }],
    ...{ exchange: 2, after: "response.output_text.delta" },
    text: ARRIVED,
    kept: { arrived: 1 },
  },
  "inside a tool call": {
    replies: [{ tools: [TOOL] }],
    ...{ exchange: 2, after: "response.function_call_arguments.delta" },
  },
  "after a complete tool call": {
    replies: [{ tools: [TOOL] }],
    ...{ exchange: 2, after: "response.output_item.done" },
    // OMP keeps the call, with the note that it was not executed.
    history: CALL_AND_RESULT,
  },
  "after the tool ran and more text arrived": {
    replies: [{ tools: [TOOL] }, { text: TEXT }],
    ...{ exchange: 3, after: "response.output_text.delta" },
    text: ARRIVED,
    ran: ["bash"],
    history: CALL_AND_RESULT,
    kept: { arrived: 1, result: 1 },
  },
};

const breakOff = (bench: Bench, { replies, exchange, after }: Break) => {
  const until = after === "response.create" ? stalled(bench, exchange) : undefined;
  const cut: MessageCut = { after, exchange, until };
  bench.upstreams.codex.enqueue({}, ...replies);
  return bench.proxy.inject({ upgrade: true, times: 1, cut });
};

for (const [name, fault] of Object.entries(BREAKS)) {
  scenario("W5", `the WebSocket breaks ${name}`, async (s) => {
    const { exchange, text = "", ran = [], history = [], kept } = fault;
    const { bench, rpc, runs } = await start(s);
    breakOff(bench, fault);
    expect(await rpc.prompt("Hello")).toMatchObject(completed);
    const broken = await rpc.prompt("Go on");
    expect(broken).toMatchObject({ status: "error", error: expect.stringContaining(CLOSED), text });
    expect(bench.proxy.injections).toMatchObject([{ action: "cut", detail: `after ${fault.after}` }]);

    // The upstream was asked once for each request, and nothing is sent again.
    await Bun.sleep(SETTLE_MS);
    expect(attempts(bench)).toEqual(["handshake 101"]);
    expect(asked(bench)).toEqual([exchange]);
    expect(sockets(bench)).toMatchObject([{ client: { outcome: "cut" } }]);
    expect(bench.upstreams.codex.requests).toHaveLength(exchange);
    expect(toolsRun(rpc.frames)).toEqual(ran);

    // The user goes on. One request carries what has arrived, and names no reply of the broken connection.
    const next = await rpc.prompt("What now?");
    expect(next).toMatchObject(completed);
    await Bun.sleep(SETTLE_MS);
    expect(attempts(bench)).toEqual(["handshake 101", "request 200"]);
    const [post] = posts(bench);
    expect(post?.probe).toMatchObject({ arrived: 0, lost: 0, result: 0, ...kept });
    expect(post?.body?.previousResponse).toBeNull();
    const calls = post?.body?.turns.flatMap(({ kind, call }) => (call ? [`${kind} ${call}`] : []));
    expect(calls).toEqual(history);
    expect(toolsRun(rpc.frames)).toEqual(ran);
    expect(await runs()).toBe("run\n".repeat(ran.length));
  });
}

/** OMP starts a message for every reply that its session asks for. */
const dispatches = (frames: RpcFrame[]) =>
  frames.filter(
    ({ type, message }) => type === "message_start" && (message as { role: string }).role === "assistant",
  ).length;

// Also the control for the cases above: a second request does show, and within the time they wait.
for (const [name, arrived] of [
  ["before the first text", 0],
  ["after some text", 1],
] as const) {
  scenario("W5", `OMP's own retry of a WebSocket that broke ${name}`, async (s) => {
    const { bench, rpc } = await start(s, { settings: { "retry.enabled": true } });
    breakOff(bench, BREAKS[name] as Break);
    expect(await rpc.prompt("Hello")).toMatchObject(completed);
    const { status, text, frames } = await rpc.prompt("Go on");
    expect([status, text]).toEqual(["completed", "OK"]);
    expect(dispatches(frames)).toBe(2);
    // OMP announces a repetition. After some text it asks for the rest instead, as a new turn.
    expect(frames.filter(({ type }) => type === "auto_retry_start")).toHaveLength(arrived ? 0 : 1);
    expect(frames.filter(({ type }) => type === "agent_start")).toHaveLength(2);

    await Bun.sleep(SETTLE_MS);
    expect(attempts(bench)).toEqual(["handshake 101", "request 200"]);
    expect(asked(bench)).toEqual([2]);
    const [post] = posts(bench);
    expect(post?.probe).toMatchObject({ arrived, lost: 0 });
    const [cut] = bench.proxy.injections;
    expect((post?.at ?? 0) - (cut?.at ?? 0)).toBeWithin(0, SETTLE_MS);
  });
}

scenario("W5", "a tool round trip and a long conversation that goes on after compaction", async (s) => {
  const { bench, rpc, runs } = await start(s, { settings: { "compaction.keepRecentTokens": 1 } });
  bench.upstreams.codex.enqueue({ tools: [TOOL] });
  for (const number of [1, 2, 3]) expect(await rpc.prompt(turnText(number))).toMatchObject(completed);
  const conversation = bench.proxy.requests[0]?.messages;
  const continued = () => conversation?.sent.map(({ body }) => body?.previousResponse ?? null) ?? [];
  // Each request continues the reply before it. The second one brings the result of the tool.
  expect(attempts(bench)).toEqual(["handshake 101"]);
  expect(continued()).toEqual([null, ...(conversation?.completed.slice(0, 3) ?? [])]);
  expect(conversation?.sent.map(({ probe }) => probe.result)).toEqual([0, 1, 0, 0]);
  expect(bench.upstreams.codex.requests.at(-1)?.probe).toMatchObject({ old: 900, result: 1 });

  bench.upstreams.codex.respond(() => ({ text: "ShortSummary" }));
  await rpc.request({ type: "compact" });
  bench.upstreams.codex.respond(() => ({}));
  const before = bench.upstreams.codex.requests.length;
  for (const text of ["What now?", "And then?"]) expect(await rpc.prompt(text)).toMatchObject(completed);
  await Bun.sleep(SETTLE_MS);

  // The replies before the compaction are never continued again, only the first one after it.
  expect(conversation?.sent).toHaveLength(6);
  expect(continued().slice(4)).toEqual([null, conversation?.completed[4] as string]);
  // The upstream gets the summary instead of the old conversation.
  const after = bench.upstreams.codex.requests.slice(before);
  expect(after.map(({ probe }) => probe.old)).toEqual([0, 0]);
  expect(after.map(({ probe }) => Number(probe.summary) > 0)).toEqual([true, true]);
  expect(posts(bench)).toEqual([]);
  expect(toolsRun(rpc.frames)).toEqual(["bash"]);
  expect(await runs()).toBe("run\n");
});

/** Run a command that changes the connection. Its last notice says whether that worked. */
async function change(rpc: RpcSession, bench: Bench, line: string, key: string) {
  rpc.onDialog(WHICH_KEY, { value: key });
  rpc.onDialog(KEY_QUESTION, { value: bench.keys.secondary });
  const { frames } = await rpc.prompt(line);
  expect(notices(frames).at(-1)).toStartWith("Connected to ");
}

interface Change {
  line(bench: Bench): string;
  key: string;
  /** Why the request that was waiting is not sent. */
  reason: string;
  /** Where the next request goes, and with which key. */
  next: { path: string; port: string; keys: { authorization: string } };
}

const secondary = { authorization: "secondary" };
const OTHER_KEY = "The saved key is not confirmed for the current CLIProxyAPI address, so nothing was sent.";
const CHANGES: Record<string, Change> = {
  "another key for the same address": {
    ...{ line: () => "/cpa key", key: NEW, reason: OTHER_KEY },
    next: { port: "main", path: "/deep/v1/responses", keys: secondary },
  },
  "another address and key": {
    ...{ line: (bench) => `/cpa url ${bench.proxy.url("team")}`, key: NEW, reason: OTHER_KEY },
    next: { port: "team", path: "/team/v1/v1/responses", keys: secondary },
  },
  // The old address lies below the new one and the key is still right, so neither of them shows the change.
  "the parent of the old address with the same key": {
    ...{ line: (bench) => `/cpa url ${bench.proxy.url("main")}`, key: KEEP },
    reason: "The CLIProxyAPI connection changed during this request, so nothing more was sent.",
    next: { port: "main", path: "/v1/responses", keys: { authorization: "primary" } },
  },
};
const OLD = { port: "main", path: "/deep/v1/responses", keys: { authorization: "primary" } };

for (const [name, { line, key, reason, next }] of Object.entries(CHANGES)) {
  scenario("W6", `${name} while a WebSocket is open`, async (s) => {
    const { bench, rpc } = await start(s, { address: CHILD });
    for (const text of ["Hello", "Go on"]) expect(await rpc.prompt(text)).toMatchObject(completed);
    // The WebSocket is in use for the whole conversation.
    expect(asked(bench)).toEqual([2]);
    await change(rpc, bench, line(bench), key);
    for (const text of ["What now?", "And then?"]) expect(await rpc.prompt(text)).toMatchObject(completed);
    await Bun.sleep(SETTLE_MS);
    expect(attempts(bench)).toEqual(["handshake 101", "handshake 101"]);
    expect(sockets(bench)).toMatchObject([OLD, next]);
    expect(asked(bench)).toEqual([2, 2]);
    // Replies of the old connection mean nothing to the new one.
    expect(sockets(bench)[1]?.messages?.sent[0]?.body?.previousResponse).toBeNull();
  });

  // Without the change the same answer leads to a request at the same address, see W3.
  scenario("W6", `${name} while a WebSocket opens that is then refused`, async (s) => {
    const { bench, rpc } = await start(s, { address: CHILD });
    const release = Promise.withResolvers<void>();
    const held = bench.proxy.inject({
      ...{ upgrade: true, times: 1 },
      delay: release.promise,
      respond: { status: 405 },
    });
    const waiting = rpc.prompt("Hello");
    while (held.fired === 0) await Bun.sleep(10);
    await change(rpc, bench, line(bench), key);
    expect(attempts(bench)).toEqual(["handshake null"]);
    release.resolve();
    expect(await waiting).toMatchObject({ status: "error", error: expect.stringContaining(reason) });
    await Bun.sleep(SETTLE_MS);
    expect(attempts(bench)).toEqual(["handshake 405"]);
    expect(bench.upstreams.codex.requests).toEqual([]);

    expect(await rpc.prompt("Go on")).toMatchObject(completed);
    // OMP has learned that this address takes no WebSockets, whatever the key is.
    const sameAddress = next.path === OLD.path;
    expect(attempts(bench)).toEqual(["handshake 405", sameAddress ? "request 200" : "handshake 101"]);
    expect(inference(bench)).toMatchObject([OLD, next]);
  });
}

scenario("W6", "a WebSocket that opens after the change still finishes its reply", async (s) => {
  const { bench, rpc } = await start(s, { address: CHILD });
  const { line, key, next } = CHANGES["another address and key"] as Change;
  const release = Promise.withResolvers<void>();
  const held = bench.proxy.inject({ upgrade: true, times: 1, delay: release.promise });
  const waiting = rpc.prompt("Hello");
  while (held.fired === 0) await Bun.sleep(10);
  await change(rpc, bench, line(bench), key);
  release.resolve();
  expect(await waiting).toMatchObject(completed);
  expect(await rpc.prompt("Go on")).toMatchObject(completed);
  await Bun.sleep(SETTLE_MS);
  expect(attempts(bench)).toEqual(["handshake 101", "handshake 101"]);
  expect(sockets(bench)).toMatchObject([OLD, next]);
  expect(asked(bench)).toEqual([1, 1]);
});

scenario("W6", "keys in the headers of modelOverrides are never sent", async (s) => {
  const foreign = "Bearer sk-from-model-overrides";
  const headers = { Authorization: foreign, "X-Api-Key": foreign, "X-Marker": "yes" };
  const { bench, rpc } = await start(s, { modelOverrides: { [MODEL]: { headers } } });
  expect(await rpc.prompt("Hello")).toMatchObject(completed);
  await change(rpc, bench, "/cpa key", NEW);
  // The new WebSocket is refused, so this message goes over SSE.
  bench.proxy.inject({ upgrade: true, respond: { status: 405 } });
  expect(await rpc.prompt("Go on")).toMatchObject(completed);
  expect(attempts(bench)).toEqual(["handshake 101", "handshake 405", "request 200"]);
  // Exactly these keys. The marker shows that OMP does apply the headers of the user.
  const sent = inference(bench);
  expect(sent.map(({ keys }) => keys)).toEqual([{ authorization: "primary" }, secondary, secondary]);
  for (const { headers } of sent) expect(headers).toContain("x-marker");
  for (const { keys } of bench.proxy.requests) {
    expect(["primary", "secondary"]).toContain(keys.authorization as string);
    expect(Object.keys(keys)).toEqual(["authorization"]);
  }
});
