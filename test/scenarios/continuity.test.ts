import { expect } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Bench, type Channel, type ChannelKind, startBench } from "../bench/index.ts";
import { OWNERSHIP_CATALOG } from "../bench/proxy.ts";
import type { Fact, Probe } from "../bench/record.ts";
import { type IncomingCall, REASONING_STATE, type Reply } from "../bench/upstream.ts";
import type { RpcSession } from "../drivers/index.ts";
import { SubagentTeam } from "../drivers/subagents.ts";
import { type Scenario, scenario } from "../runner/scenario.ts";
import { CONFIG, edit, history, inference, notices, signIn, toolsRun } from "./support.ts";

const MODEL = "acme/shared";
const SELECT = { args: ["--model", `cliproxyapi/${MODEL}`] };
/** Time for anything OMP might still send or run. */
const SETTLE_MS = 1_500;

interface Protocol {
  name: string;
  path: string;
  /**
   * Every field and every `type` that OMP needs to write a conversation with tools and reasoning in this
   * protocol. Anything else in a request was left over from another one.
   */
  words: string[];
  /** Some of them that no other protocol has, for the control of that check. */
  distinct: string[];
}

const RESPONSES: Protocol = {
  name: "OpenAI Responses",
  path: "/v1/responses",
  words: [
    ...["model", "instructions", "input", "tools", "stream", "store", "prompt_cache_key"],
    ...["include", "reasoning", "effort", "summary", "summary_text", "encrypted_content"],
    ...["type", "message", "role", "status", "content", "input_text", "output_text", "text", "annotations"],
    ...["function_call", "call_id", "name", "arguments", "function_call_output", "output"],
    ...["custom_tool_call", "custom_tool_call_output"],
  ],
  distinct: ["call_id", "encrypted_content", "summary_text"],
};
const CHAT: Protocol = {
  name: "OpenAI Chat Completions",
  path: "/v1/chat/completions",
  words: [
    ...["model", "messages", "tools", "stream", "stream_options", "include_usage", "store"],
    ...["reasoning_effort", "role", "content", "type", "text"],
    ...["tool_calls", "id", "function", "name", "arguments", "tool_call_id"],
  ],
  distinct: ["tool_calls", "tool_call_id", "reasoning_effort"],
};
const MESSAGES: Protocol = {
  name: "Anthropic Messages",
  path: "/v1/messages?beta=true",
  words: [
    ...["model", "system", "messages", "tools", "stream", "max_tokens", "metadata", "user_id"],
    ...["output_config", "effort", "context_management", "edits", "clear_thinking_20251015", "keep"],
    ...["type", "role", "content", "text", "cache_control", "ephemeral"],
    ...["thinking", "adaptive", "signature"],
    ...["tool_use", "id", "name", "input", "tool_result", "tool_use_id", "is_error"],
  ],
  distinct: ["tool_use", "tool_use_id", "tool_result", "signature", "cache_control"],
};
const GEMINI: Protocol = {
  name: "Google Gemini",
  path: `/v1beta/models/${MODEL}:streamGenerateContent?alt=sse`,
  words: [
    ...["contents", "systemInstruction", "tools", "role", "parts", "text", "thought", "thoughtSignature"],
    ...["generationConfig", "thinkingConfig", "includeThoughts", "thinkingLevel"],
    ...["functionCall", "name", "args", "functionResponse", "response", "output"],
  ],
  distinct: ["functionCall", "functionResponse"],
};

const THINKING = { levels: ["low", "high"] };
/** One model, served by the same channel all the time. Its real owner comes first in every scenario. */
const CHANNELS = {
  claude: { kind: "claude", models: [{ name: "claude-test", alias: MODEL, thinking: THINKING }] },
  codex: { kind: "codex", models: [{ name: "gpt-6.1-sol", alias: MODEL }] },
  chat: { kind: "chat", name: "moonshot", models: [{ name: "kimi-k2", alias: MODEL }] },
} satisfies Partial<Record<ChannelKind, Channel>>;

/** A signed-in profile with routing by owner. `own` makes the next list name another owner of the model. */
async function start(s: Scenario, kind: keyof typeof CHANNELS, probe: Probe) {
  const bench = await s.use(startBench({ channels: [CHANNELS[kind]], probe }));
  const omp = await s.omp();
  await omp.writeAgentFile(CONFIG, JSON.stringify({ routeByModelFamily: true }));
  await signIn(omp, bench);
  bench.reset();
  let owner: string | undefined;
  bench.proxy.inject({
    path: OWNERSHIP_CATALOG,
    rewrite: ({ data, ...rest }) => {
      expect(data.map(({ id }: { id: string }) => id)).toEqual([MODEL]);
      return { ...rest, data: [{ ...data[0], owned_by: owner }] };
    },
  });
  return {
    ...{ bench, omp, upstream: bench.upstreams[kind] },
    own: (next: string) => {
      owner = next;
    },
    content: (name: string) => readFile(join(omp.projectDir, name), "utf8").catch(() => undefined),
  };
}

const refresh = async (rpc: RpcSession) => notices((await rpc.prompt("/cpa refresh")).frames);
const REFRESHED = "The model list is up to date. 1 model is available.";
const changedTo = ({ name }: Protocol) =>
  `CLIProxyAPI changed ${MODEL}. The change applies from the next message. Its protocol is now ${name}.`;

/** Call tools by the names they were offered under. With Messages, OMP puts a "_" in front of them. */
function asOffered(reply: Reply, { body }: IncomingCall): Reply {
  const offered = (body.tools ?? []).map((tool: { name?: string }) => tool.name);
  const tools = reply.tools?.map((tool) =>
    offered.includes(`_${tool.name}`) ? { ...tool, name: `_${tool.name}` } : tool,
  );
  return { ...reply, tools };
}

/** A tool without a grammar that leaves a line behind every time it runs. The line is also its result. */
const shell = (line: string) => ({ name: "bash", arguments: { command: `echo ${line} | tee -a runs.txt` } });

/** Fields and types of a request, without what belongs to the tools themselves. */
function wordsOf(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) wordsOf(item, found);
  else if (typeof value === "object" && value !== null) {
    for (const [name, child] of Object.entries(value)) {
      found.add(name);
      if (name === "type" && typeof child === "string") found.add(child);
      const ofTools = name === "tools" || name === "args" || (name === "input" && !Array.isArray(child));
      if (!ofTools) wordsOf(child, found);
    }
  }
  return found;
}

/** What the scenario itself made everybody say, wherever a protocol puts it. In JSON a line break ends in "n". */
const SAID = /(ask|run|answer)-\d/g;

const numbered = (name: string, values: Iterable<string>): Record<string, Fact> =>
  Object.fromEntries([...values].map((value, index) => [`${name} ${index}`, value]));

const conversation: Probe = ({ body }) => {
  const { messages, input, contents } = (body ?? {}) as Record<string, unknown>;
  const turns = JSON.stringify(messages ?? input ?? contents) ?? "";
  return {
    ...numbered("word", wordsOf(body)),
    ...numbered("said", turns.match(SAID) ?? []),
    // Only the protocol it came with can use it.
    state: turns.includes(REASONING_STATE),
    // Names that OMP uses with Messages only.
    marked: turns.includes('"_bash"'),
  };
};

type Received = Pick<Bench["proxy"]["requests"][number], "probe">;
const facts = ({ probe }: Received, name: string) =>
  Object.keys(probe)
    .filter((key) => key.startsWith(`${name} `))
    .map((key) => String(probe[key]));
const foreign = (request: Received | undefined, { words }: Protocol) =>
  request && facts(request, "word").filter((word) => !words.includes(word));

interface Part {
  owner: string;
  protocol: Protocol;
  /** The tool that the model calls in this part, `edit` in its native format. */
  tool: "bash" | "edit";
  /** Every call and result so far, as this protocol writes them. */
  exchanged: string[];
}

/** One message with a tool call in each protocol, all in the same conversation. */
async function converse(s: Scenario, kind: keyof typeof CHANNELS, parts: Part[]) {
  const { bench, omp, upstream, own, content } = await start(s, kind, conversation);
  await writeFile(join(omp.projectDir, "note.txt"), "first\n");
  // Gemini links a result to its call by the name of the tool.
  for (const name of ["bash", "call-1", "call-2", "call-3"]) bench.labels.name(name, name);
  const replies: Reply[] = [];
  upstream.respond((call) => asOffered(replies.shift() ?? {}, call));

  own(parts[0]?.owner ?? "");
  await using rpc = await omp.rpc(SELECT);
  await rpc.request({ type: "set_thinking_level", level: "high" });
  const said: string[] = [];
  const ran: string[] = [];
  for (const [index, { owner, protocol, tool, exchanged }] of parts.entries()) {
    const number = index + 1;
    if (index > 0) {
      own(owner);
      expect(await refresh(rpc)).toEqual([changedTo(protocol), REFRESHED]);
    }
    bench.proxy.requests.length = 0;
    upstream.requests.length = 0;

    const [id, line] = [`call-${number}`, `run-${number}`];
    const call = tool === "bash" ? { ...shell(line), id } : edit(bench, id, true, line);
    replies.push({ reasoning: "Thinking", tools: [call] }, { reasoning: "More", text: `answer-${number}` });
    const turn = await rpc.prompt(`ask-${number}`);
    expect(turn).toMatchObject({ status: "completed", text: `answer-${number}` });
    ran.push(tool);
    expect(toolsRun(turn.frames)).toEqual(ran.slice(-1));

    await Bun.sleep(SETTLE_MS);
    expect(replies).toEqual([]);
    const requests = inference(bench);
    expect(requests).toMatchObject(
      Array(2).fill({ path: protocol.path, body: { model: MODEL }, client: { status: 200 } }),
    );
    // Nothing is lost, repeated or moved, on either side of CLIProxyAPI. The line is in the call and in its result.
    const before = [...said, `ask-${number}`];
    const after = [...before, line, line];
    for (const received of [requests, upstream.requests]) {
      expect(received.map((request) => facts(request, "said"))).toEqual([before, after]);
    }
    said.push(...after.slice(said.length), `answer-${number}`);
    expect(history(bench.proxy)).toEqual([exchanged.slice(0, -2), exchanged]);
    expect(toolsRun(rpc.frames)).toEqual(ran.toSorted());

    for (const request of requests) expect(foreign(request, protocol)).toEqual([]);
    expect(requests.map(({ probe }) => probe.marked)).toEqual([false, protocol === MESSAGES]);
    // Reasoning state goes back only over the protocol of the channel, the one that it came with.
    const isOwn = protocol === parts[0]?.protocol;
    expect(requests.map(({ probe }) => probe.state)).toEqual([isOwn && index > 0, isOwn]);

    // Control: these checks do find what the next protocol must not get.
    const next = parts[index + 1]?.protocol;
    if (next) {
      expect(foreign(requests[1], next)).toEqual(expect.arrayContaining(protocol.distinct));
    }
  }
  return { note: await content("note.txt"), runs: await content("runs.txt") };
}

const pair = (call: string, result: string, id: string) => [`${call} ${id}`, `${result} ${id}`];
const asFunction = (id: string) => pair("function_call", "function_call_output", id);
const asCustom = (id: string) => pair("custom_tool_call", "custom_tool_call_output", id);
const asCall = (id: string) => pair("tool_call", "tool_result", id);

scenario("H1", "a function tool, from Messages to Gemini", async (s) => {
  const files = await converse(s, "claude", [
    { owner: "anthropic", protocol: MESSAGES, tool: "bash", exchanged: asCall("call-1") },
    {
      ...{ owner: "google", protocol: GEMINI, tool: "bash" },
      exchanged: [...asCall("bash"), ...asCall("bash")],
    },
  ]);
  expect(files).toEqual({ note: "first\n", runs: "run-1\nrun-2\n" });
});

scenario("H1", "a function tool, from Responses to Chat and back", async (s) => {
  const files = await converse(s, "codex", [
    { owner: "openai", protocol: RESPONSES, tool: "bash", exchanged: asFunction("call-1") },
    {
      ...{ owner: "moonshot", protocol: CHAT, tool: "bash" },
      exchanged: [...asCall("call-1"), ...asCall("call-2")],
    },
    {
      ...{ owner: "openai", protocol: RESPONSES, tool: "bash" },
      exchanged: ["call-1", "call-2", "call-3"].flatMap(asFunction),
    },
  ]);
  expect(files).toEqual({ note: "first\n", runs: "run-1\nrun-2\nrun-3\n" });
});

// OMP turns such a call into one of a function with the same text, so there is no reason to refuse.
scenario("H1", "a native grammar tool, from Responses to Chat, goes on", async (s) => {
  const files = await converse(s, "codex", [
    { owner: "openai", protocol: RESPONSES, tool: "edit", exchanged: asCustom("call-1") },
    {
      ...{ owner: "moonshot", protocol: CHAT, tool: "bash" },
      exchanged: [...asCall("call-1"), ...asCall("call-2")],
    },
  ]);
  expect(files).toEqual({ note: "first\nrun-1\n", runs: "run-2\n" });
});

/** Whose request it is. The conversation of the main session also contains the assignments. */
const sender: Probe = ({ body }) => {
  const text = JSON.stringify(body) ?? "";
  const assigned = /Start team\d+ now\./.test(text) ? null : /Assignment for (team\d+-\d+)\./.exec(text);
  return { sender: assigned?.[1] ?? "main" };
};
const sentBy = (bench: Bench, name: string) =>
  inference(bench)
    .filter(({ probe }) => probe.sender === name)
    .map(({ path }) => path);

const OTHER_PROTOCOL = "gives this model another protocol, so nothing was sent";

/** Subagents that call a tool once. The first answer to each of them waits until `release` is called. */
async function subagents(
  { bench, omp, upstream }: Pick<Awaited<ReturnType<typeof start>>, "bench" | "omp" | "upstream">,
  { count, background }: { count: number; background: boolean },
) {
  const teams: { team: SubagentTeam; name: string; release(): void }[] = [];
  const held = new Map<string, Promise<void>>();
  for (let index = 0; index < count; index += 1) {
    const team = await SubagentTeam.install(omp, { count: 1, tools: ["bash"], background });
    const name = team.names[0] ?? "";
    const { promise, resolve } = Promise.withResolvers<void>();
    held.set(name, promise);
    teams.push({ team, name, release: resolve });
  }
  const subagent = (name: string, turn: number): Reply =>
    turn === 1 ? { delay: held.get(name), tools: [shell(name)] } : { text: `Done by ${name}` };
  upstream.respond((call) => {
    for (const { team } of teams) {
      const reply = team.reply(call, subagent);
      if (reply) return asOffered(reply, call);
    }
    return {};
  });
  /** The subagent has asked and waits for its answer. */
  const isRunning = async (name: string) => {
    await teams.find((entry) => entry.name === name)?.team.started;
    const waiting = upstream.requests.filter(({ outcome }) => outcome === "pending");
    expect(waiting).toMatchObject([{ faults: ["delay"] }]);
    expect(sentBy(bench, name)).toHaveLength(1);
  };
  return { teams, isRunning };
}

/** The message in which OMP tells the main model how a background subagent ended. */
const resultOf = (rpc: RpcSession, name: string) =>
  rpc
    .waitFor(({ type, message }) => {
      const { customType, content } = (message ?? {}) as { customType?: string; content?: unknown };
      return (
        type === "message_end" &&
        customType === "async-result" &&
        String(content).includes(`<task-result id="${name}"`)
      );
    })
    .then(({ message }) => String((message as { content: string }).content));

for (const [kind, steps] of [
  [
    "claude",
    [
      ["anthropic", MESSAGES],
      ["antigravity", GEMINI],
    ],
  ],
  [
    "chat",
    [
      ["moonshot", CHAT],
      ["somebody-else", RESPONSES],
      ["moonshot", CHAT],
    ],
  ],
] as const) {
  scenario("R9", steps.map(([owner]) => owner).join(", then "), async (s) => {
    const { bench, omp, upstream, own, content } = await start(s, kind, sender);
    const { teams, isRunning } = await subagents(
      { bench, omp, upstream },
      { count: steps.length, background: true },
    );
    own(steps[0][0]);
    await using rpc = await omp.rpc(SELECT);
    let runs = "";
    for (const [index, { team, name, release }] of teams.entries()) {
      const [, { path }] = steps[index] ?? steps[0];
      const next = steps[index + 1];
      bench.proxy.requests.length = 0;

      // A new subagent uses the protocol of the present owner, like the main session.
      expect(await rpc.prompt(team.prompt)).toMatchObject({ status: "completed", text: "OK" });
      await isRunning(name);
      expect(sentBy(bench, name)).toEqual([path]);
      expect(sentBy(bench, "main")).toEqual([path, path]);
      runs += `${name}\n`;

      if (!next) {
        release();
        expect(await resultOf(rpc, name)).toContain(`Done by ${name}`);
        expect(sentBy(bench, name)).toEqual([path, path]);
        expect(await content("runs.txt")).toBe(runs);
        return;
      }

      const [owner, protocol] = next;
      own(owner);
      expect(await refresh(rpc)).toEqual([changedTo(protocol), REFRESHED]);
      // The main session goes on while the subagent still waits.
      bench.proxy.requests.length = 0;
      expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
      expect(sentBy(bench, "main")).toEqual([protocol.path]);

      const from = rpc.frames.length;
      release();
      const result = await resultOf(rpc, name);
      expect(result).toContain('status="failed');
      expect(result).toContain(OTHER_PROTOCOL);
      await Bun.sleep(SETTLE_MS);
      // It had its answer and ran the tool, but the result went nowhere, neither the old way nor the new one.
      expect(await content("runs.txt")).toBe(runs);
      expect(sentBy(bench, name)).toEqual([]);
      expect(notices(rpc.frames.slice(from))).toEqual([expect.stringContaining(OTHER_PROTOCOL)]);
      // OMP passes the reason on to the main model.
      expect(sentBy(bench, "main")).toEqual([protocol.path, protocol.path]);
    }
  });
}

scenario(
  "R9",
  "a reply that waits for the subagent stops with it, and the next message goes on",
  async (s) => {
    const { bench, omp, upstream, own, content } = await start(s, "claude", sender);
    const { teams, isRunning } = await subagents({ bench, omp, upstream }, { count: 1, background: false });
    const [{ team, name, release } = { team: undefined, name: "", release() {} }] = teams;
    bench.labels.name("task", "task");
    own("anthropic");
    await using rpc = await omp.rpc(SELECT);
    const reply = rpc.prompt(team?.prompt ?? "");
    await isRunning(name);
    own("antigravity");
    // During a reply nothing is selected.
    expect(await refresh(rpc)).toEqual([REFRESHED]);
    bench.proxy.requests.length = 0;
    release();
    const { status, error } = await reply;
    expect([status, error]).toEqual(["error", expect.stringContaining(OTHER_PROTOCOL)]);
    await Bun.sleep(SETTLE_MS);
    expect(inference(bench)).toEqual([]);
    expect(notices(rpc.frames)).toContain(changedTo(GEMINI));

    expect(await rpc.prompt("Go on")).toMatchObject({ status: "completed", text: "OK" });
    await Bun.sleep(SETTLE_MS);
    expect(inference(bench)).toMatchObject([{ path: GEMINI.path, probe: { sender: "main" } }]);
    // What the subagent left behind is still there, and nothing was started again.
    expect(history(bench.proxy)).toEqual([asCall("task")]);
    expect(toolsRun(rpc.frames)).toEqual(["task"]);
    expect(await content("runs.txt")).toBe(`${name}\n`);
  },
);
