import { expect } from "bun:test";
import { type Bench, type Channel, type ChannelKind, startBench } from "../bench/index.ts";
import { ENHANCED_CATALOG, OWNERSHIP_CATALOG } from "../bench/proxy.ts";
import type { RequestRecord } from "../bench/record.ts";
import type { RpcFrame, RpcSession } from "../drivers/index.ts";
import { SubagentTeam, subagentOf } from "../drivers/subagents.ts";
import { scenario } from "../runner/scenario.ts";
import { answerLogin, asOffered, isUpdate, toolsRun } from "./support.ts";

// The way of a new user for each protocol: sign in once, turn routing by owner on, choose a model and work with
// it. Nothing tells OMP or the extension which protocol a model uses, and no name gives it away.

interface Offered {
  /** Scenario of the protocol that the owner leads to. */
  id: string;
  /** What CLIProxyAPI itself reports as `owned_by`. */
  owner: string;
  kind: ChannelKind;
  alias: string;
  /** Where the requests arrive, below the service root. */
  path: string;
  key: "authorization" | "x-goog-api-key";
}

const RESPONSES = { id: "M1", path: "/v1/responses", key: "authorization" } as const;
const MESSAGES = { id: "M2", path: "/v1/messages?beta=true", key: "authorization" } as const;
const GEMINI = { id: "M3", key: "x-goog-api-key" } as const;
const CHAT = { id: "M4", path: "/v1/chat/completions", key: "authorization" } as const;

/** Every scenario offers all of them, so that each model could also get the protocol of another one. */
const MODELS: Offered[] = [
  { ...RESPONSES, owner: "openai", kind: "codex", alias: "team/amber" },
  { ...RESPONSES, owner: "xai", kind: "chat", alias: "team/birch" },
  { ...RESPONSES, owner: "some-other-service", kind: "chat", alias: "team/coral" },
  { ...MESSAGES, owner: "anthropic", kind: "claude", alias: "team/dusk" },
  {
    ...{ ...GEMINI, owner: "google", kind: "gemini", alias: "team/ember" },
    path: "/v1beta/models/team/ember:streamGenerateContent?alt=sse",
  },
  {
    ...{ ...GEMINI, owner: "antigravity", kind: "chat", alias: "team/frost" },
    path: "/v1beta/models/team/frost:streamGenerateContent?alt=sse",
  },
  { ...CHAT, owner: "moonshot", kind: "chat", alias: "team/grove" },
];

const CHANNELS = MODELS.map(
  ({ kind, owner, alias }): Channel => ({
    kind,
    // The other kinds have a fixed owner.
    ...(kind === "chat" ? { name: owner } : {}),
    models: [{ name: alias.replace("team/", "upstream-"), alias }],
  }),
);

/** What the tool prints. The command does not contain it, so only a tool that ran can have sent it. */
const RESULT = "ResultFromTool";
/** Changes nothing on the machine. */
const TOOL = { name: "bash", arguments: { command: "printf 'Result%s' FromTool" } };
const STREAMED = "FirstPart.SecondPart";
const completed = (text: string) => ({ status: "completed", text });

/**
 * Put the rows of both lists into a fixed order. The rows themselves are those of CLIProxyAPI. At the position
 * of each model, the list of owners has one of another protocol, so matching by position would always be wrong.
 */
function reorder(bench: Bench) {
  const owners = [...MODELS.slice(3), ...MODELS.slice(0, 3)];
  for (const [index, { id }] of MODELS.entries()) expect(owners[index]?.id).not.toBe(id);
  const sorted = <Name extends string>(
    rows: Record<Name, string>[],
    name: Name,
    order: Pick<Offered, "alias">[],
  ) => {
    expect(rows.map((row) => row[name]).sort()).toEqual(MODELS.map(({ alias }) => alias));
    return order.map(({ alias }) => rows.find((row) => row[name] === alias));
  };
  return [
    bench.proxy.inject({
      path: ENHANCED_CATALOG,
      rewrite: ({ models, ...rest }) => ({ ...rest, models: sorted(models, "slug", MODELS) }),
    }),
    bench.proxy.inject({
      path: OWNERSHIP_CATALOG,
      rewrite: ({ data, ...rest }) => {
        const rows = sorted(data, "id", owners);
        expect(rows).toMatchObject(owners.map(({ owner }) => ({ owned_by: owner })));
        return { ...rest, data: rows };
      },
    }),
  ];
}

/** Send a message whose answer pauses halfway, and see the first half arrive before the second one exists. */
async function expectStreaming(bench: Bench, rpc: RpcSession, { kind }: Offered) {
  const release = Promise.withResolvers<void>();
  bench.upstreams[kind].enqueue({ text: STREAMED, stall: { after: "first-text", until: release.promise } });
  const from = rpc.frames.length;
  const turn = rpc.prompt("Say something");
  await rpc.waitFor((frame) => isUpdate(frame, "text_delta"), { from });
  release.resolve();
  expect(await turn).toMatchObject(completed(STREAMED));
}

/** One call and its result, linked to each other, and the result is what the tool printed. */
function expectExchange(request: RequestRecord | undefined) {
  const linked = (request?.body?.turns ?? []).filter(({ call }) => call !== undefined);
  expect(linked.map(({ kind }) => kind)).toEqual([
    expect.stringMatching(/^(tool|function)_call$/),
    expect.stringMatching(/^(tool_result|function_call_output)$/),
  ]);
  expect(new Set(linked.map(({ call }) => call)).size).toBe(1);
  expect(request?.probe.results).toBe(1);
}

/** Events of one subagent, as if it were a session of its own. */
const framesOf = (frames: RpcFrame[], name: string) =>
  frames.flatMap(({ type, payload }) => {
    const { id, event } = (payload ?? {}) as { id?: string; event?: RpcFrame };
    return type === "subagent_event" && id === name && event ? [event] : [];
  });

for (const { id } of [RESPONSES, MESSAGES, GEMINI, CHAT]) {
  const models = MODELS.filter((model) => model.id === id);

  scenario(id, `owned by ${models.map(({ owner }) => owner).join(", ")}`, async (s) => {
    const probe = ({ body }: { body: unknown }) => ({
      agent: subagentOf(body) ?? null,
      results: (JSON.stringify(body) ?? "").split(RESULT).length - 1,
    });
    const bench = await s.use(startBench({ channels: CHANNELS, probe }));
    const reordered = reorder(bench);
    const omp = await s.omp();
    const teams: [Offered, SubagentTeam][] = [];
    for (const model of models)
      teams.push([model, await SubagentTeam.install(omp, { count: 1, tools: ["bash"] })]);

    {
      await using tui = await omp.tui();
      await answerLogin(tui, bench.keys.primary, bench.proxy.url("team"));
      await tui.waitFor("Credentials saved to");
      expect(reordered.map(({ fired }) => fired)).toEqual([1, 0]);
      // The address is found and checked. From here on every request counts.
      bench.proxy.requests.length = 0;
      await tui.submit("/cpa routing on");
      await tui.waitFor("Routing by model owner: on");
      expect(await tui.exit()).toBe(0);
    }
    expect(reordered.map(({ fired }) => fired)).toEqual([2, 1]);
    const onMount = { port: "team", mounted: true, client: { status: 200, outcome: "complete" } };
    expect(bench.proxy.requests).toMatchObject([onMount, onMount]);

    await using rpc = await omp.rpc({ args: ["--model", `cliproxyapi/${models[0]?.alias}`] });
    await rpc.request({ type: "set_subagent_subscription", level: "events" });
    for (const [model, team] of teams) {
      const upstream = bench.upstreams[model.kind];
      bench.proxy.requests.length = 0;
      upstream.requests.length = 0;
      await rpc.request({ type: "new_session" });
      await rpc.request({ type: "set_model", provider: "cliproxyapi", modelId: model.alias });

      await expectStreaming(bench, rpc, model);

      let called = false;
      upstream.respond((call) => {
        const answer = team.reply(call, (_name, turn) =>
          turn === 1 ? { text: "Looking", tools: [TOOL] } : { text: "Found" },
        );
        if (answer) return asOffered(answer, call);
        if (called) return { text: "Done" };
        called = true;
        return asOffered({ tools: [TOOL] }, call);
      });
      const turn = await rpc.prompt("Use the tool");
      expect(turn).toMatchObject(completed("Done"));
      expect(toolsRun(turn.frames)).toEqual(["bash"]);

      // A subagent does the same in a conversation of its own.
      await rpc.request({ type: "new_session" });
      const [name = ""] = team.names;
      const work = await rpc.prompt(team.prompt, { timeout: 60_000 });
      expect(work).toMatchObject(completed("Done"));
      const own = framesOf(work.frames, name);
      expect(toolsRun(own)).toEqual(["bash"]);
      expect(own.some((frame) => isUpdate(frame, "text_delta"))).toBe(true);
      const final = own.findLast(
        ({ type, message }) => type === "message_end" && Object(message).role === "assistant",
      );
      expect(final?.message).toMatchObject({
        stopReason: "stop",
        content: [{ type: "text", text: "Found" }],
      });

      // Three requests for the first two messages of the main session, then the subagent between two more.
      // The same on both sides of CLIProxyAPI, and nothing else at any port.
      const senders = [null, null, null, null, name, name, null];
      for (const { requests } of [bench.proxy, upstream]) {
        expect(requests.map(({ probe }) => probe.agent)).toEqual(senders);
        expectExchange(requests[2]);
        expectExchange(requests[5]);
      }
      for (const request of bench.proxy.requests) {
        const path = `/team/v1${model.path}`;
        expect(request).toMatchObject({ ...onMount, method: "POST", path, body: { model: model.alias } });
        expect(request.keys).toEqual({ [model.key]: "primary" });
      }
    }
  });
}
