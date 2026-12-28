import { expect } from "bun:test";
import { type ChannelModel, startBench } from "../bench/index.ts";
import { ENHANCED_CATALOG } from "../bench/proxy.ts";
import type { Labels, MessageFacts } from "../bench/record.ts";
import { scenario } from "../runner/scenario.ts";
import { notices, signIn } from "./support.ts";

const WEBSOCKETS = "providers.openaiResponsesWebsockets";
const UPDATE = "configuration_update";
const LEVELS = ["low", "high", "high"];

/** One fact for each item of the history: the level of an update, or a label of the whole item. */
function history(body: unknown, labels: Labels) {
  const { input = [], tools = [] } = (body ?? {}) as {
    input?: { type?: string; reasoning?: { effort: string } }[];
    tools?: unknown[];
  };
  const items = input.map((item, index) => [
    `item${index}`,
    item.type === UPDATE
      ? `${UPDATE}:${item.reasoning?.effort}`
      : labels.of("item", JSON.stringify({ ...item, id: undefined, status: undefined })),
  ]);
  return {
    ...Object.fromEntries(items),
    tools: tools.length > 0 ? labels.of("tools", JSON.stringify(tools)) : null,
  };
}

const items = ({ probe }: MessageFacts) =>
  Object.entries(probe).flatMap(([name, fact]) => (name.startsWith("item") ? [String(fact)] : []));
const updates = (message: MessageFacts) => items(message).filter((item) => item.startsWith(UPDATE));
/** The level named for the whole request. */
const baseline = ({ body }: MessageFacts) => body?.effort;
/** The level in force for the newest message. */
const effective = (message: MessageFacts) => updates(message).at(-1)?.split(":")[1] ?? baseline(message);

interface Case {
  name: string;
  /** `name` is what CLIProxyAPI asks the upstream for, and decides what it announces. */
  model: ChannelModel;
  /** Replaces what CLIProxyAPI announces. */
  announces?: false;
  /** What OMP names for the whole request, and what the upstream gets there. */
  baselines: { sent: string[]; received: string[] };
  /** Updates in the complete history of each request. */
  updates: { sent: string[][]; received: string[][] };
  status: string;
}

const PINNED = ["low", "low", "low"];
const NONE = [[], [], []];
const ONE = [[], [`${UPDATE}:high`], [`${UPDATE}:high`]];

const CASES: Case[] = [
  {
    name: "CLIProxyAPI passes the update on",
    model: { name: "gpt-6.1-sol", alias: "acme/coder", "support-configuration-update": true },
    baselines: { sent: PINNED, received: PINNED },
    updates: { sent: ONE, received: ONE },
    status: "on, ",
  },
  {
    // CLIProxyAPI announces updates all the same. The level is right, but the start of the request changes.
    name: "CLIProxyAPI turns the update into an ordinary level",
    model: { name: "gpt-6.1-sol", alias: "acme/coder" },
    baselines: { sent: PINNED, received: LEVELS },
    updates: { sent: ONE, received: NONE },
    status: "on, ",
  },
  {
    // OMP alone would send updates to a model of this name, and this CLIProxyAPI would pass them on.
    name: "the model list does not announce updates",
    model: { name: "gpt-6.1-sol", alias: "gpt-6.1-sol", "support-configuration-update": true },
    announces: false,
    baselines: { sent: LEVELS, received: LEVELS },
    updates: { sent: NONE, received: NONE },
    status: "off, ",
  },
];

for (const transport of ["SSE", "WebSocket"]) {
  for (const { name, model, announces, baselines, updates: expected, status } of CASES) {
    scenario("O3", `${transport}: ${name}`, async (s) => {
      const bench = await s.use(
        startBench({
          channels: [{ kind: "codex", models: [model] }],
          probe: ({ body }, labels) => history(body, labels),
        }),
      );
      const announced: unknown[] = [];
      bench.proxy.inject({
        path: ENHANCED_CATALOG,
        rewrite: (catalog) => {
          for (const row of catalog.models) {
            announced.push(row.supports_reasoning_effort_updates);
            if (announces !== undefined) row.supports_reasoning_effort_updates = announces;
          }
          return catalog;
        },
      });
      const omp = await s.omp({ settings: { [WEBSOCKETS]: transport === "WebSocket" } });
      await signIn(omp, bench);
      expect(announced).toEqual([true]);
      bench.reset();

      await using rpc = await omp.rpc({ args: ["--model", `cliproxyapi/${model.alias}`] });
      for (const [index, level] of LEVELS.entries()) {
        await rpc.request({ type: "set_thinking_level", level });
        bench.upstreams.codex.enqueue({ text: `Reply ${index}` });
        const turn = await rpc.prompt(`Message ${index}`);
        expect(turn).toMatchObject({ status: "completed", text: `Reply ${index}` });
      }

      const { requests } = bench.proxy;
      const isSocket = transport === "WebSocket";
      expect(requests.map(({ upgrade }) => upgrade)).toEqual(isSocket ? [true] : [false, false, false]);
      const sent: MessageFacts[] = isSocket ? (requests[0]?.messages?.sent ?? []) : requests;
      const received: MessageFacts[] = bench.upstreams.codex.requests;

      expect(received.map(effective)).toEqual(LEVELS);
      expect(sent.map(baseline)).toEqual(baselines.sent);
      expect(received.map(baseline)).toEqual(baselines.received);
      expect(received.map(updates)).toEqual(expected.received);
      // On an open WebSocket OMP sends only what is new.
      const added = expected.sent.map((all, index) => all.slice(expected.sent[index - 1]?.length));
      expect(sent.map(updates)).toEqual(isSocket ? added : expected.sent);
      // The update comes right before the message for which the level changed.
      for (const [, second] of [sent, received]) {
        if (second && updates(second).length > 0) expect(items(second).at(-2)).toStartWith(UPDATE);
      }

      // What a cache can reuse stays the same.
      for (const messages of [sent, received]) {
        expect(messages).toHaveLength(LEVELS.length);
        const [first] = messages;
        const fixed = ({ body, probe }: MessageFacts) => [body?.instructions, probe.tools, body?.cacheKey];
        for (const fact of first ? fixed(first) : []) expect(fact).toBeString();
        expect(messages.map(fixed)).toEqual(messages.map(() => (first ? fixed(first) : [])));
      }
      const [one = [], two = [], three = []] = received.map(items);
      expect(two.slice(0, one.length)).toEqual(one);
      expect(three.slice(0, two.length)).toEqual(two);

      const [text = ""] = notices((await rpc.prompt("/cpa status")).frames);
      expect(text).toContain(`\nThinking level updates: ${status}`);
    });
  }
}
