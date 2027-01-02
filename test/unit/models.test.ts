import { expect, test } from "bun:test";
import { describeCatalogs, modelRow } from "../../src/catalog/models.ts";
import { chat } from "../../src/protocols/chat.ts";
import { gemini } from "../../src/protocols/gemini.ts";
import { messages } from "../../src/protocols/messages.ts";
import type { Protocol } from "../../src/protocols/protocol.ts";
import { responses } from "../../src/protocols/responses.ts";

const ALL: [string, Protocol][] = [
  ["Responses", responses],
  ["Chat Completions", chat],
  ["Messages", messages],
  ["Gemini", gemini],
];
const levels = (...efforts: string[]) => ({
  supported_reasoning_levels: efforts.map((effort) => ({ effort })),
});
const row = (fields: object, protocol = responses) => modelRow("team/alias", { ...fields }, protocol);

test("a complete row", () => {
  const model = {
    slug: "team/alias",
    display_name: "Team Alias",
    context_window: 272_000,
    max_context_window: 1_000_000,
    max_tokens: 128_000,
    input_modalities: ["text", "image", "audio"],
    default_reasoning_level: "medium",
    supports_reasoning_effort_updates: true,
    ...levels("low", "medium", "high"),
  };
  expect(modelRow("team/alias", model, responses)).toEqual({
    id: "team/alias",
    name: "Team Alias",
    api: "openai-responses",
    input: ["text", "image"],
    contextWindow: 272_000,
    maxContextWindow: 1_000_000,
    maxTokens: 128_000,
    omitMaxOutputTokens: false,
    reasoning: true,
    thinking: { mode: "effort", efforts: ["low", "medium", "high"], defaultLevel: "medium" } as never,
    compat: { supportsConfigurationUpdate: true, reasoningDisableMode: "none-effort" },
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    supportsTools: true,
  });
});

test.each(ALL)(
  "an empty %s row still states everything that OMP would otherwise find out",
  (_name, protocol) => {
    expect(row({}, protocol)).toMatchObject({
      id: "team/alias",
      name: "team/alias",
      input: ["text"],
      contextWindow: 128_000,
      maxTokens: 16_384,
      reasoning: false,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      supportsTools: true,
    });
    expect(row({}, protocol)).not.toHaveProperty("thinking");
  },
);

test.each([0, -1, 1.5, "200000", null, Number.NaN])("a limit of %p counts as missing", (value) => {
  const result = row({ context_window: value, max_context_window: value, max_tokens: value });
  expect(result).toMatchObject({ contextWindow: 128_000, maxTokens: 16_384, omitMaxOutputTokens: true });
  expect(result).not.toHaveProperty("maxContextWindow");
});

test("the larger window is only stated if it is larger", () => {
  expect(row({ context_window: 2000, max_context_window: 2000 })).not.toHaveProperty("maxContextWindow");
  expect(row({ context_window: 2000, max_context_window: 1000 })).not.toHaveProperty("maxContextWindow");
  expect(row({ context_window: 2000, max_context_window: 3000 })).toMatchObject({ maxContextWindow: 3000 });
});

test("an unknown output limit is left out of requests, except with Messages, which needs one", () => {
  const omitted = (fields: object) => ALL.map(([, protocol]) => row(fields, protocol).omitMaxOutputTokens);
  expect(omitted({})).toEqual([true, true, false, true]);
  expect(omitted({ max_tokens: 5000 })).toEqual([false, false, false, false]);
});

test.each([
  [
    ["text", "image"],
    ["text", "image"],
  ],
  [
    ["image", "text", "video"],
    ["text", "image"],
  ],
  [["text"], ["text"]],
  [[], ["text"]],
  [undefined, ["text"]],
])("input types %j become %j", (announced, input) => {
  expect(row({ input_modalities: announced })).toMatchObject({ input });
});

const EVERY_LEVEL = levels(
  ...[
    "persistent",
    "ultra",
    "max",
    "xhigh",
    "high",
    "high",
    "medium",
    "low",
    "minimal",
    "none",
    "auto",
    "new",
  ],
);

test.each([
  [
    "Responses",
    responses,
    { mode: "effort", efforts: ["minimal", "low", "medium", "high", "xhigh", "max"] },
    { supportsConfigurationUpdate: false, reasoningDisableMode: "none-effort" },
  ],
  [
    "Chat Completions",
    chat,
    { mode: "effort", efforts: ["minimal", "low", "medium", "high", "xhigh", "max"] },
    { thinkingFormat: "openai", reasoningDisableMode: "none-effort" },
  ],
  [
    "Messages",
    messages,
    { mode: "anthropic-adaptive", efforts: ["low", "medium", "high", "xhigh", "max"] },
    { disabledThinking: "disabled" },
  ],
  [
    "Gemini",
    gemini,
    { mode: "google-level", efforts: ["minimal", "low", "medium", "high", "xhigh"], suppressWhenOff: true },
    undefined,
  ],
] as const)("%s offers its levels once and in order", (_name, protocol, thinking, compat) => {
  const result = row(EVERY_LEVEL, protocol);
  expect(result.reasoning).toBe(true);
  expect(result.thinking as unknown).toEqual(thinking);
  expect(result.compat as unknown).toEqual(compat);
});

test("the default level is only taken if the protocol offers it", () => {
  const offered = (level: string, protocol: Protocol) =>
    row({ ...EVERY_LEVEL, default_reasoning_level: level }, protocol).thinking?.defaultLevel as string;
  expect(offered("max", responses)).toBe("max");
  expect(offered("max", gemini)).toBeUndefined();
  expect(offered("minimal", messages)).toBeUndefined();
  expect(offered("ultra", chat)).toBeUndefined();
});

test.each(ALL)("a %s model without a usable level can chat but does not reason", (_name, protocol) => {
  const result = row(levels("none", "ultra"), protocol);
  expect(result.reasoning).toBe(false);
  expect(result).not.toHaveProperty("thinking");
  for (const control of ["disabledThinking", "reasoningDisableMode"])
    expect(result.compat ?? {}).not.toHaveProperty(control);
});

test("effort updates are stated in both directions and only for Responses", () => {
  const update = (value: unknown, protocol: Protocol) =>
    (row({ supports_reasoning_effort_updates: value }, protocol).compat ?? {}) as object;
  expect(update(true, responses)).toEqual({ supportsConfigurationUpdate: true });
  expect(update("true", responses)).toEqual({ supportsConfigurationUpdate: false });
  for (const protocol of [chat, messages, gemini]) {
    expect(update(true, protocol)).not.toHaveProperty("supportsConfigurationUpdate");
  }
});

test("only listed models appear, under their full names, with what sending needs to know", () => {
  const { models, rows } = describeCatalogs({
    fetchedAt: "2026-01-01T00:00:00.000Z",
    enhanced: [
      { slug: "Team/Alias", visibility: "list", prefer_websockets: true },
      { slug: "team/alias", visibility: "list", supports_openai_grammar_tools: true },
      { slug: "patches", visibility: "list", apply_patch_tool_type: "freeform", prefer_websockets: "true" },
      { slug: "hidden", visibility: "hide" },
      { slug: "unmarked" },
      { visibility: "list" },
      { slug: "", visibility: "list" },
    ],
  });
  expect(models.map(({ id, api }) => [id, api])).toEqual([
    ["Team/Alias", "openai-responses"],
    ["team/alias", "openai-responses"],
    ["patches", "openai-responses"],
  ]);
  expect(rows).toEqual({
    "Team/Alias": { api: "openai-responses", websockets: true, grammarTools: false },
    "team/alias": { api: "openai-responses", websockets: false, grammarTools: true },
    patches: { api: "openai-responses", websockets: false, grammarTools: false },
  });
});

test("opaque IDs survive serialization and terminal control characters never reach OMP", () => {
  const unsafe = ["escape\u001b[2J", "control\u0085", "override\u202e", "isolate\u2066", "mark\u200e"];
  const { models, rows } = describeCatalogs({
    fetchedAt: "2026-01-01",
    enhanced: [
      { slug: "__proto__", visibility: "list" },
      ...unsafe.flatMap((name, i) => [
        { slug: name, visibility: "list" },
        { slug: `safe/${i}`, visibility: "list", display_name: name },
      ]),
    ],
  });
  const ids = ["__proto__", ...unsafe.map((_, i) => `safe/${i}`)];
  expect(models.map(({ id, name }) => [id, name])).toEqual(ids.map((id) => [id, id]));
  const stored = JSON.parse(JSON.stringify(rows));
  expect(Object.keys(stored)).toEqual(ids);
  for (const id of ids) expect(stored[id].api).toBe("openai-responses");
});

test("the list keeps what CLIProxyAPI really announces, never what stands in for it", () => {
  const announced = (fields: object) =>
    describeCatalogs({
      fetchedAt: "2026-01-01T00:00:00.000Z",
      enhanced: [{ slug: "a", visibility: "list", ...fields }],
    }).rows.a?.announced;
  expect(
    announced({ context_window: 200_000, max_tokens: 5000, input_modalities: ["audio", "text", "video"] }),
  ).toEqual({ contextWindow: 200_000, maxTokens: 5000, input: ["text", "audio"] });
  expect(announced({ context_window: 200_000 })).toEqual({ contextWindow: 200_000 });
  expect(announced({})).toBeUndefined();
  expect(announced({ context_window: -1, max_tokens: "5000", input_modalities: [] })).toBeUndefined();
});
