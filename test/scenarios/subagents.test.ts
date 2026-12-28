import { expect } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type Bench, startBench } from "../bench/index.ts";
import type { MessageFacts } from "../bench/record.ts";
import type { Reply } from "../bench/upstream.ts";
import type { OmpProfile, RpcSession } from "../drivers/index.ts";
import { FIRST_WORKER_AT, SubagentTeam, subagentOf } from "../drivers/subagents.ts";
import { type Scenario, scenario } from "../runner/scenario.ts";
import { baseline, effective, history, UPDATE, updates } from "./effort.ts";
import { attempts, CONFIG, inference, SNAPSHOT, signIn, WEBSOCKETS } from "./support.ts";

// Subagents share the thread of the main session or run in a worker thread, where OMP keeps no session state.

const MODEL = "cliproxyapi/acme/coder";
const LEVELS = ["low", "high", "high"];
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
