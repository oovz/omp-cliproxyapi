import { expect } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type Bench, startBench } from "../bench/index.ts";
import type { MessageFacts } from "../bench/record.ts";
import type { Reply, UpstreamRecord } from "../bench/upstream.ts";
import type { OmpProfile, RpcSession } from "../drivers/index.ts";
import { FIRST_WORKER_AT, type SubagentPlacement, SubagentTeam, subagentOf } from "../drivers/subagents.ts";
import { type Scenario, scenario } from "../runner/scenario.ts";
import { baseline, effective, history, UPDATE, updates } from "./effort.ts";
import {
  activeLogins,
  attempts,
  CONFIG,
  inference,
  moveToTeam,
  notices,
  SNAPSHOT,
  signIn,
  WEBSOCKETS,
} from "./support.ts";

// Subagents share the thread of the main session or run in a worker thread, where OMP keeps no session state.

const MODEL = "cliproxyapi/acme/coder";
const LEVELS = ["low", "high", "high"];
/** OMP decides after a turn whether to send anything else. It would arrive within this time. */
const SETTLE_MS = 1_500;
const never = new Promise<void>(() => {});
const completed = { status: "completed", text: "OK" };

/** A signed-in profile. CLIProxyAPI announces WebSockets and level updates for the model, and passes both on. */
async function start(s: Scenario, settings: Record<string, unknown> = {}) {
  const bench = await s.use(
    startBench({
      channels: [
        {
          kind: "codex",
          models: [{ name: "gpt-6.1-sol", alias: "acme/coder", "support-configuration-update": true }],
        },
        { kind: "chat", name: "moonshot", models: [{ name: "kimi-k2", alias: "acme/writer" }] },
      ],
      probe: ({ body }, labels) => ({ agent: subagentOf(body) ?? null, ...history(body, labels) }),
    }),
  );
  const omp = await s.omp({ settings });
  await signIn(omp, bench);
  bench.reset();
  return { bench, omp };
}

/** A tool call that leaves a line behind every time it runs. */
const note = (name: string, line: string): Reply => ({
  tools: [{ name: "bash", arguments: { command: `echo ${line} >> ${name}.txt` } }],
});
const notes = (omp: OmpProfile, name: string) =>
  readFile(join(omp.projectDir, `${name}.txt`), "utf8").catch(() => "");

/** Requests and WebSockets of one subagent, or of the main session. */
const sentBy = (bench: Bench, name: string | null) =>
  inference(bench).filter(({ messages, probe }) => (messages?.sent[0] ?? { probe }).probe.agent === name);

const settingsOf = async (rpc: RpcSession, omp: OmpProfile) => {
  const { model, thinkingLevel } = await rpc.request<Record<string, unknown>>({ type: "get_state" });
  const files = ["config.yml", CONFIG, SNAPSHOT].map((name) => omp.readAgentFile(name));
  return { model, thinkingLevel, files: await Promise.all(files) };
};

scenario("S1", async (s) => {
  const { bench, omp } = await start(s, { [WEBSOCKETS]: true });
  const members = { tools: ["bash"], thinking: "low", thenThinking: "high" };
  const alone = await SubagentTeam.install(omp, { ...members, count: 1 });
  const crowd = await SubagentTeam.install(omp, { ...members, count: FIRST_WORKER_AT + 1 });
  await using rpc = await omp.rpc({ args: ["--model", MODEL] });

  // The main session has an open WebSocket and has changed its level on it.
  for (const level of ["low", "high"]) {
    await rpc.request({ type: "set_thinking_level", level });
    expect(await rpc.prompt("Hello")).toMatchObject(completed);
  }
  expect(attempts(bench)).toEqual(["handshake 101"]);
  const main = inference(bench)[0]?.messages;
  if (!main) throw new Error("The main session has no WebSocket");
  expect(main.sent.map(updates)).toEqual([[], [`${UPDATE}:high`]]);
  const before = await settingsOf(rpc, omp);
  expect(before).toMatchObject({ model: { id: "acme/coder" }, thinkingLevel: "high" });

  for (const team of [alone, crowd]) {
    const frames = main.sent.length;
    bench.upstreams.codex.respond(
      (call) =>
        team.reply(call, (name, turn) => (turn < 3 ? note(name, `round ${turn}`) : { text: "Done" })) ?? {},
    );
    expect(await rpc.prompt(team.prompt, { timeout: 90_000 })).toMatchObject(completed);
    // The message of the user and the result of the subagents, whatever those did in between.
    expect(main.sent).toHaveLength(frames + 2);
  }
  expect(await settingsOf(rpc, omp)).toEqual(before);
  expect(await rpc.prompt("Thanks")).toMatchObject(completed);

  // The main session continued its own conversation from reply to reply and changed nothing.
  expect(sentBy(bench, null)).toMatchObject([{ client: { status: 101, outcome: "pending" } }]);
  expect(main.sent.map(({ body }) => body?.previousResponse ?? null)).toEqual([
    null,
    ...main.completed.slice(0, -1),
  ]);
  expect(main.sent.map(baseline)).toEqual(main.sent.map(() => "low"));
  expect(main.sent.slice(2).flatMap(updates)).toEqual([]);

  const [first, ...others] = [await alone.placements(), await crowd.placements()].flat();
  expect(first?.thread).toBe("main");
  expect(new Set(others.map(({ thread }) => thread))).toEqual(new Set(["main", "worker"]));
  let expected = 1;
  for (const { name, thread } of [first, ...others].filter((entry) => entry !== undefined)) {
    const own = sentBy(bench, name);
    const isWorker = thread === "worker";
    expected += isWorker ? 3 : 1;
    const messages: MessageFacts[] = isWorker ? own : (own[0]?.messages?.sent ?? []);
    expect([name, thread, own.map(({ upgrade, client }) => [upgrade, client.status])]).toEqual([
      ...[name, thread],
      // One WebSocket of its own shows that the worker threads could have opened one too.
      isWorker ? LEVELS.map(() => [false, 200]) : [[true, 101]],
    ]);
    expect(messages.map(baseline)).toEqual(isWorker ? LEVELS : LEVELS.map(() => "low"));
    expect(messages.map(updates)).toEqual(isWorker ? [[], [], []] : [[], [`${UPDATE}:high`], []]);
    for (const { port, keys } of own) {
      expect({ port, keys }).toEqual({ port: "main", keys: { authorization: "primary" } });
    }

    const received = bench.upstreams.codex.requests.filter(({ probe }) => probe.agent === name);
    expect(received.map(effective)).toEqual(LEVELS);
    expect(await notes(omp, name)).toBe("round 1\nround 2\n");
  }
  // Nothing else was sent, so no handshake of a worker thread failed either.
  expect(inference(bench)).toHaveLength(expected);
});

const threadsOf = (placements: SubagentPlacement[]) => new Set(placements.map(({ thread }) => thread));

/** Resolves once the upstream holds back the answers to this many requests. */
async function stalled(bench: Bench, count: number) {
  const waiting = () =>
    bench.upstreams.codex.requests.filter(
      ({ outcome, faults }) => outcome === "pending" && faults.some((fault) => fault.startsWith("stall:")),
    );
  while (waiting().length < count) await Bun.sleep(20);
}

for (const where of ["this OMP process", "another OMP process"]) {
  scenario("S2", `the connection changes in ${where} while subagents work`, async (s) => {
    const { bench, omp } = await start(s, { [WEBSOCKETS]: true });
    const team = await SubagentTeam.install(omp, { count: FIRST_WORKER_AT, tools: ["bash"] });
    const open = () => s.use(omp.rpc({ args: ["--model", MODEL] }));
    const rpc = await open();
    const changer = where === "this OMP process" ? rpc : await open();
    const release = Promise.withResolvers<void>();
    const held = { stall: { after: "tools", until: release.promise } } as const;
    bench.upstreams.codex.respond(
      (call) =>
        team.reply(call, (name, turn) =>
          turn === 1 ? { ...note(name, "ran"), ...held } : { text: "Done" },
        ) ?? {},
    );
    const turn = rpc.prompt(team.prompt, { timeout: 90_000 });
    await stalled(bench, team.names.length);
    expect((await moveToTeam(changer, bench)).at(-1)).toStartWith("Connected to ");
    release.resolve();
    expect(await turn).toMatchObject(completed);
    await Bun.sleep(SETTLE_MS);

    const placements = await team.placements();
    expect(threadsOf(placements)).toEqual(new Set(["main", "worker"]));
    // The replies that were running end where they began. Everything after them uses the new connection.
    const before = { port: "main", keys: { authorization: "primary" } };
    const after = { port: "team", keys: { authorization: "secondary" } };
    for (const { name, thread } of [...placements, { name: null, thread: "main" }]) {
      const upgrade = thread === "main";
      const status = upgrade ? 101 : 200;
      const own = sentBy(bench, name);
      expect(own).toMatchObject([
        { ...before, upgrade, client: { status } },
        { ...after, upgrade, client: { status } },
      ]);
      if (upgrade) expect(own.map(({ messages }) => messages?.sent.length)).toEqual([1, 1]);
      if (name) expect(await notes(omp, name)).toBe("ran\n");
    }
    expect(inference(bench)).toHaveLength(2 * (team.names.length + 1));
    expect(notices(rpc.frames).filter((text) => !/^(Checking|Connected to) /.test(text))).toEqual([]);
  });
}

type Rounds = (name: string, turn: number) => Reply;
const works: Rounds = (name, turn) => (turn === 1 ? note(name, "ran") : { text: "Done" });

/**
 * A main session that uses another provider, so that only its subagents need CLIProxyAPI. The first team works
 * and shows that they reach it. The second one is for the fault.
 */
async function startWithOther(s: Scenario, settings: Record<string, unknown> = {}) {
  const { bench, omp } = await start(s, settings);
  const args = ["--model", await omp.addOtherModel({ baseUrl: bench.upstreams.chat.url })];
  const members = { count: FIRST_WORKER_AT, tools: ["bash"], model: MODEL };
  const teams = [await SubagentTeam.install(omp, members), await SubagentTeam.install(omp, members)] as const;
  const rpc = await s.use(omp.rpc({ args }));

  /** Let a team work, and return for each subagent what it sent and what the main model was told about it. */
  async function run(team: SubagentTeam, rounds: Rounds) {
    bench.proxy.requests.length = 0;
    bench.upstreams.codex.requests.length = 0;
    let results = "";
    bench.upstreams.codex.respond((call) => team.reply(call, rounds) ?? {});
    bench.upstreams.chat.respond((call) => {
      const reply = team.reply(call, rounds);
      if (reply) return reply;
      const { messages } = call.body as { messages: { role: string; content: unknown }[] };
      results = String(messages.findLast(({ role }) => role === "tool")?.content);
      return {};
    });
    const turn = await rpc.prompt(team.prompt, { timeout: 90_000 });
    expect(turn).toMatchObject(completed);
    await Bun.sleep(SETTLE_MS);

    const placements = await team.placements();
    expect(threadsOf(placements)).toEqual(new Set(["main", "worker"]));
    const members = placements.map(async ({ name, thread }) => ({
      isWorker: thread === "worker",
      told: new RegExp(`<task-result id="${name}"[^]*?</task-result>`).exec(results)?.[0],
      received: bench.upstreams.codex.requests.filter(({ probe }) => probe.agent === name).length,
      ran: await notes(omp, name),
    }));
    // One notice is enough for the user, however many subagents there are.
    return { members: await Promise.all(members), told: new Set(notices(turn.frames)) };
  }

  const { members: working, told } = await run(teams[0], works);
  for (const member of working) {
    expect(member).toMatchObject({ told: expect.stringContaining("Done"), received: 2, ran: "ran\n" });
  }
  expect(told).toEqual(new Set());
  return { bench, omp, team: teams[1], run };
}

scenario("S2", "subagents that start with an unconfirmed connection send nothing", async (s) => {
  const { bench, omp, team, run } = await startWithOther(s, { [WEBSOCKETS]: true });
  const settings = JSON.parse((await omp.readAgentFile(CONFIG)) ?? "");
  await omp.writeAgentFile(CONFIG, JSON.stringify({ ...settings, baseUrl: bench.proxy.url("team") }));
  const reason = "The saved key is not confirmed for the current CLIProxyAPI address, so nothing was sent.";
  const { members, told } = await run(team, works);
  expect(bench.proxy.requests).toEqual([]);
  for (const member of members) {
    expect(member).toMatchObject({ told: expect.stringContaining(reason), received: 0, ran: "" });
  }
  expect([...told]).toEqual([expect.stringMatching(/^The saved key is not confirmed .* \/cpa key /)]);
});

scenario("S2", "CLIProxyAPI rejects the key of subagents", async (s) => {
  const { bench, omp, team, run } = await startWithOther(s, { [WEBSOCKETS]: true });
  const respond = { status: 401, body: { error: "Invalid API key" } };
  bench.proxy.inject({ method: "POST", respond });
  bench.proxy.inject({ upgrade: true, respond });
  const { members, told } = await run(team, works);
  for (const { isWorker, ...member } of members) {
    const reason = isWorker ? "401 Invalid API key" : "websocket upgrade rejected (HTTP 401)";
    expect(member).toMatchObject({ told: expect.stringContaining(reason), received: 0, ran: "" });
  }
  // One attempt of each, and no request after a refused handshake.
  const expected = members.map(({ isWorker }) => (isWorker ? "request 401" : "handshake 401"));
  expect(attempts(bench).sort()).toEqual(expected.sort());
  expect([...told].sort()).toEqual([
    "CLIProxyAPI rejected the API key. Run /cpa key to enter another one.",
    expect.stringMatching(/^The API key was rejected when OMP opened a WebSocket .* \/cpa key /),
  ]);
  expect(activeLogins(omp)).toMatchObject([{ key: bench.keys.primary }]);
});

scenario("S2", "an upstream refuses subagents after their tools ran", async (s) => {
  const { bench, team, run } = await startWithOther(s);
  const message = "Reason from upstream";
  const refusal = { status: 403, body: { error: { message, type: "mock_error", code: "mock" } } };
  const { members, told } = await run(team, (name, turn) => (turn === 1 ? note(name, "ran") : refusal));
  for (const member of members) {
    expect(member).toMatchObject({ told: expect.stringContaining(message), received: 2, ran: "ran\n" });
  }
  expect(attempts(bench).sort()).toEqual([
    ...members.map(() => "request 200"),
    ...members.map(() => "request 403"),
  ]);
  expect(told).toEqual(new Set());
});

interface Cancellation {
  reply(name: string): Reply;
  /** Resolves when it is time to cancel. */
  moment(bench: Bench, omp: OmpProfile, names: string[]): Promise<unknown>;
  /** What became of the request of every subagent, as the upstream sees it. */
  outcome: UpstreamRecord["outcome"];
  ran: string;
}

const CANCELLATIONS: Record<string, Cancellation> = {
  "before any text": {
    reply: () => ({ stall: { after: "headers", until: never } }),
    moment: (bench, _omp, names) => stalled(bench, names.length),
    outcome: "caller-closed",
    ran: "",
  },
  "after a tool call, before the reply ends": {
    reply: (name) => ({ ...note(name, "ran"), stall: { after: "tools", until: never } }),
    moment: (bench, _omp, names) => stalled(bench, names.length),
    outcome: "caller-closed",
    ran: "",
  },
  "while their tools run": {
    reply: (name) => ({
      tools: [{ name: "bash", arguments: { command: `echo ran >> ${name}.txt; sleep 60` } }],
    }),
    moment: async (_bench, omp, names) => {
      for (const name of names) while (!(await notes(omp, name))) await Bun.sleep(20);
    },
    outcome: "complete",
    ran: "ran\n",
  },
};

for (const [when, { reply, moment, outcome, ran }] of Object.entries(CANCELLATIONS)) {
  // OMP's own retries stay on, because they must not repeat a cancelled request either.
  scenario("S2", `subagents are cancelled ${when}`, async (s) => {
    const { bench, omp } = await start(s, { [WEBSOCKETS]: true });
    const team = await SubagentTeam.install(omp, { count: FIRST_WORKER_AT, tools: ["bash"] });
    await using rpc = await omp.rpc({ args: ["--model", MODEL] });
    bench.upstreams.codex.respond((call) => team.reply(call, reply) ?? {});
    const turn = rpc.prompt(team.prompt, { timeout: 90_000 });
    await moment(bench, omp, team.names);
    await rpc.request({ type: "abort" });
    expect((await turn).status).toBe("aborted");
    expect(threadsOf(await team.placements())).toEqual(new Set(["main", "worker"]));

    const received = bench.upstreams.codex.requests;
    const check = async () => {
      await Bun.sleep(SETTLE_MS);
      for (const name of team.names) {
        const own = received.filter(({ probe }) => probe.agent === name);
        expect([name, own.map((request) => request.outcome)]).toEqual([name, [outcome]]);
        expect(await notes(omp, name)).toBe(ran);
      }
      expect(inference(bench).filter(({ messages, probe }) => !messages && probe.agent === null)).toEqual([]);
    };
    await check();
    expect(received).toHaveLength(1 + team.names.length);
    expect(notices(rpc.frames)).toEqual([]);

    // The main session goes on with one request, and nothing of what was cancelled comes back.
    expect(await rpc.prompt("Go on")).toMatchObject(completed);
    await check();
    expect(received).toHaveLength(2 + team.names.length);
  });
}
