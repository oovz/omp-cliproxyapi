import { expect } from "bun:test";
import { join } from "node:path";
import { startBench } from "../bench/index.ts";
import type { Fact, Labels } from "../bench/record.ts";
import { scenario } from "../runner/scenario.ts";
import { CONFIG, notices, signIn } from "./support.ts";

const MODEL = "acme/thinker";
/** OMP puts this in front of the system instructions of every Messages provider that is not its own. */
const IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";

interface Block {
  text?: string;
  type?: string;
  name?: string;
  cache_control?: { type: string; ttl?: string };
}

/** Where a request has cache breakpoints and of which kind, and what a cache would have to find again. */
function caching(body: unknown, labels: Labels): Record<string, Fact> {
  const {
    system = [],
    tools = [],
    messages = [],
  } = (body ?? {}) as {
    system?: Block[];
    tools?: Block[];
    messages?: { content: string | Block[] }[];
  };
  const blocks = messages.flatMap(({ content }) => (typeof content === "string" ? [] : content));
  const breakpoints = (carriers: Block[]) =>
    carriers.flatMap(({ cache_control: mark }) => (mark ? [`${mark.type}${mark.ttl ?? ""}`] : [])).join(" ");
  const digest = (carriers: Block[]) =>
    labels.of("part", JSON.stringify(carriers.map(({ cache_control: _, ...rest }) => rest)));
  return {
    identity: breakpoints(system.filter(({ text }) => text === IDENTITY)),
    system: breakpoints(system.filter(({ text }) => text !== IDENTITY)),
    tools: breakpoints(tools),
    messages: breakpoints(blocks),
    // The first block belongs to OMP and changes with every request.
    systemContent: digest(system.slice(1)),
    toolsContent: digest(tools),
    calls: blocks.flatMap(({ type, name = "" }) => (type === "tool_use" ? [name] : [])).join(" "),
  };
}

for (const [name, settings, isCached] of [
  ["by default", {}, true],
  ["turned off", { "providers.cacheRetention": "none" }, false],
] as const) {
  scenario("O5", `a conversation with a tool, caching ${name}`, async (s) => {
    const bench = await s.use(
      startBench({
        channels: [{ kind: "claude", models: [{ name: "claude-test", alias: MODEL }] }],
        probe: ({ body }, labels) => caching(body, labels),
      }),
    );
    const omp = await s.omp({ settings });
    const direct = {
      ...{ baseUrl: `${bench.proxy.url("main")}/v1`, api: "anthropic-messages", apiKey: bench.keys.primary },
      models: [{ id: MODEL, reasoning: false }],
    };
    await omp.writeAgentFile("models.yml", JSON.stringify({ providers: { direct } }));
    await omp.writeAgentFile(CONFIG, JSON.stringify({ routeByModelFamily: true }));
    await signIn(omp, bench, "team");
    await Bun.write(join(omp.projectDir, "note.txt"), "A note");

    /** Two messages, the first of which needs a tool. */
    const converse = async (provider: string) => {
      bench.reset();
      await using rpc = await omp.rpc({ args: ["--model", `${provider}/${MODEL}`] });
      // OMP marks its tools with "_", and a model calls them by the names it was given.
      bench.upstreams.claude.enqueue({ tools: [{ name: "_read", arguments: { path: "note.txt" } }] });
      const first = await rpc.prompt("Read note.txt");
      expect(first).toMatchObject({ status: "completed", text: "OK" });
      expect(first.frames.filter(({ type }) => type === "tool_execution_end")).toMatchObject([
        { toolName: "read", isError: false },
      ]);
      expect(await rpc.prompt("Thanks")).toMatchObject({ status: "completed", text: "OK" });
      const status =
        provider === "direct" ? "" : notices((await rpc.prompt("/cpa status")).frames).join("\n");
      return { sent: [...bench.proxy.requests], received: [...bench.upstreams.claude.requests], status };
    };

    const { sent, received, status } = await converse("cliproxyapi");
    expect(sent.map(({ port, path, keys, client }) => [port, path, keys, client.status])).toEqual(
      Array(3).fill(["team", "/team/v1/v1/messages?beta=true", { authorization: "primary" }, 200]),
    );
    expect(sent[0]?.body?.tools.map(({ name }) => name)).toContain("_read");
    expect(sent.map(({ probe }) => probe.calls)).toEqual(["", "_read", "_read"]);
    for (const requests of [sent, received]) {
      const [one = [], two = [], three = []] = requests.map(({ body }) =>
        body?.turns.filter(({ role }) => role !== "system"),
      );
      expect(two.slice(0, one.length)).toEqual(one);
      expect(three.slice(0, two.length)).toEqual(two);
      const [called] = two.filter(({ kind }) => kind === "tool_call");
      expect(called?.call).toBeTruthy();
      expect(two.at(-1)).toEqual({ kind: "tool_result", role: "tool", call: called?.call });
    }

    // What a cache can reuse stays the same.
    expect(new Set(sent.map(({ probe }) => probe.systemContent)).size).toBe(1);
    expect(new Set(sent.map(({ probe }) => probe.toolsContent)).size).toBe(1);
    for (const { probe } of sent) {
      const { system, tools, messages } = probe;
      if (isCached) {
        // Short-lived ones without a lifetime of their own.
        expect([system, tools]).toEqual(["ephemeral", "ephemeral"]);
        expect(messages).toMatch(/^ephemeral( ephemeral)*$/);
      } else expect([system, tools, messages]).toEqual(["", "", ""]);
    }
    expect(status).toContain(`\nPrompt cache: ${isCached ? "on" : "off, as chosen in the OMP settings"}`);
    console.log(`O5: caching ${name}, on OMP's identity block: ${JSON.stringify(sent[0]?.probe.identity)}`);

    // Control: OMP alone sets exactly the same ones, also the one on its identity block.
    const places = ({ probe: { identity, system, tools, messages } }: (typeof sent)[number]) => ({
      ...{ identity, system, tools, messages },
    });
    expect((await converse("direct")).sent.map(places)).toEqual(sent.map(places));
  });
}
