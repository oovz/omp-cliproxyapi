import { expect } from "bun:test";
import { startBench } from "../bench/index.ts";
import { scenario } from "../runner/scenario.ts";
import { command, formats, inference, signIn, statusOf, WEBSOCKETS } from "./support.ts";

/** OMP recognizes the name and prefers developer messages. CLIProxyAPI announces everything for the upstream. */
const COMPLETE = "team/gpt-6.3-astra";
/** OMP shows this and `team/kimi-k2-thinking` as one model. CLIProxyAPI announces nothing special for them. */
const PAIR = "team/kimi-k2";
/** Uses another protocol, and the user has corrected what OMP knows about it. */
const CORRECTED = "acme/writer";

const levels = { thinking: { levels: ["low", "high"] } };

/** Every subject, in the order of the status, whose first line says whether there is a connection. */
const SUBJECTS = [
  ...["Address", "Model list", "Routing by model owner", "Protocol of the current model", "Transport"],
  ...["Context window", "Output limit", "Input types", "Thinking levels"],
  ...["Developer instructions", "Prompt cache", "Thinking level updates", "Native grammar tools"],
];
/** Only for a pair that OMP shows as one model. */
const REAL_MODEL = "Model asked at the current thinking level";
const NOT_FOR_PROTOCOL = /\bnot apply\b/;

/** The model as OMP finally uses it. */
interface HostState {
  model: { id: string; contextWindow: number; maxTokens: number; input: string[] };
  thinkingLevels: string[];
}

scenario("D10", async (s) => {
  const bench = await s.use(
    startBench({
      channels: [
        {
          kind: "codex",
          models: [
            { name: "gpt-6.1-sol", alias: COMPLETE, "support-configuration-update": true },
            { name: "unknown-model", alias: PAIR, ...levels },
            { name: "unknown-model", alias: `${PAIR}-thinking`, ...levels },
          ],
        },
        { kind: "chat", name: "moonshot", models: [{ name: "kimi-k2", alias: CORRECTED }] },
      ],
    }),
  );
  const omp = await s.omp({ settings: { [WEBSOCKETS]: true } });
  const correction = { contextWindow: 200_000, maxTokens: 5_000, omitMaxOutputTokens: false };
  const modelOverrides = { [CORRECTED]: { ...correction, input: ["text", "image"] } };
  await omp.writeAgentFile("models.yml", JSON.stringify({ providers: { cliproxyapi: { modelOverrides } } }));
  await signIn(omp, bench);
  await using rpc = await omp.rpc({ args: ["--model", `cliproxyapi/${COMPLETE}`] });
  await command(rpc, "/cpa routing on");

  for (const { id, level, asked, status, sent } of [
    {
      ...{ id: COMPLETE, level: "high", asked: COMPLETE },
      status: {
        "Protocol of the current model": /Responses\b.*default/,
        Transport: /^WebSocket\b/,
        "Developer instructions": /^on\b/,
        "Thinking level updates": /^on\b/,
        "Native grammar tools": /^on\b/,
      },
      sent: { transport: "WebSocket", instructions: "developer", edit: "custom" },
    },
    ...[
      { level: "off", asked: PAIR },
      { level: "high", asked: `${PAIR}-thinking` },
    ].map((choice) => ({
      ...{ ...choice, id: PAIR },
      status: {
        "Protocol of the current model": /Responses\b.*default/,
        [REAL_MODEL]: new RegExp(`^${RegExp.escape(choice.asked)}(?![-\\w])`),
        // The reason is that CLIProxyAPI says nothing about it, not that OMP does not want it.
        Transport: /^SSE\b.*not announce/,
        "Developer instructions": /^off\b/,
        "Thinking level updates": /^off\b/,
        "Native grammar tools": /^off\b/,
      },
      sent: { transport: "SSE", instructions: "field", edit: "function" },
    })),
    {
      ...{ id: CORRECTED, level: "high", asked: CORRECTED },
      status: {
        "Protocol of the current model": /Chat Completions\b.*moonshot/,
        Transport: /^SSE\b.*Responses protocol/,
        // The correction of the user counts, and what CLIProxyAPI says is still there to compare.
        "Context window": /^200,000\b.*CLIProxyAPI/,
        "Output limit": /^5,000\b/,
        "Input types": /^text, image\b/,
        "Developer instructions": NOT_FOR_PROTOCOL,
        "Thinking level updates": NOT_FOR_PROTOCOL,
        "Native grammar tools": NOT_FOR_PROTOCOL,
      },
      sent: { transport: "SSE", instructions: null, edit: "function" },
    },
  ]) {
    await rpc.request({ type: "new_session" });
    await rpc.request({ type: "set_model", provider: "cliproxyapi", modelId: id });
    await rpc.request({ type: "set_thinking_level", level });
    const { model, thinkingLevels } = await rpc.request<HostState>({ type: "get_state" });
    expect(model.id).toBe(id);
    bench.reset();
    const shown = await statusOf(rpc);
    expect(bench.proxy.requests).toEqual([]);

    // Everything is there, in order, and the limits are those that OMP uses in the end.
    const [connection, ...labels] = Object.keys(shown);
    expect(connection).toMatch(/\bconnected\b/);
    expect(labels.filter((label) => SUBJECTS.includes(label))).toEqual(SUBJECTS);
    expect(REAL_MODEL in shown).toBe(REAL_MODEL in status);
    const host = {
      Address: bench.proxy.url("main"),
      "Model list": "4 models",
      "Routing by model owner": "on",
      "Context window": model.contextWindow.toLocaleString("en-US"),
      "Output limit": model.maxTokens.toLocaleString("en-US"),
      "Input types": model.input.join(", "),
      "Thinking levels": thinkingLevels.filter((name) => name !== "off" && name !== "auto").join(", "),
      "Prompt cache": "on",
    };
    for (const [label, state] of Object.entries(host))
      expect([label, shown[label]?.startsWith(state)]).toEqual([label, true]);
    for (const [label, state] of Object.entries(status))
      expect([label, shown[label]]).toEqual([label, expect.stringMatching(state)]);

    // The next message is sent just like that.
    expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
    const [request, ...more] = inference(bench);
    expect(more).toEqual([]);
    const body = request?.messages?.sent[0]?.body ?? request?.body ?? null;
    const isDeveloper = body?.turns[0]?.role === "developer";
    expect({
      transport: request?.upgrade ? "WebSocket" : "SSE",
      instructions: isDeveloper ? "developer" : body?.instructions ? "field" : null,
      edit: formats({ body }).edit,
    }).toEqual(sent);
    expect(body?.model).toBe(asked);
    // OMP adds a key for the prompt cache only to this protocol.
    if (request?.path === "/v1/responses") expect(body?.cacheKey).toBeString();
  }
});
