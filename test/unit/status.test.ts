import { afterEach, expect, test } from "bun:test";
import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { Settings, withActiveSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createBinding } from "../../src/profile/binding.ts";
import { cacheStatus } from "../../src/status/cache.ts";
import { connectionStatus } from "../../src/status/connection.ts";
import { effortUpdatesStatus } from "../../src/status/effort-updates.ts";
import { grammarToolsStatus } from "../../src/status/grammar-tools.ts";
import { describeHost } from "../../src/status/host.ts";
import { inspectStatus } from "../../src/status/index.ts";
import { instructionsStatus } from "../../src/status/instructions.ts";
import { limitsStatus } from "../../src/status/limits.ts";
import { protocolStatus } from "../../src/status/protocol.ts";
import { realModelStatus } from "../../src/status/real-model.ts";
import { routingStatus } from "../../src/status/routing.ts";
import { transportStatus } from "../../src/status/transport.ts";
import { CONFIG, KEY, OTHER_KEY, SNAPSHOT, useEmptyProfile } from "./support.ts";

// How a real session looks is covered by the scenarios. These are the states that need no session.

const profile = useEmptyProfile();
afterEach(() => {
  delete process.env[KEY];
});

const context = (model?: object) =>
  ({
    model,
    cwd: "/nowhere",
    modelRegistry: {
      authStorage: {
        keys: { peek: async () => KEY, source: () => undefined },
        credentials: { get: () => undefined },
      },
    },
  }) as unknown as ExtensionCommandContext;
const own = (compat: object, more: object = {}) =>
  context({ provider: "cliproxyapi", api: "openai-responses", reasoning: false, compat, ...more });

test.each([
  ["no model", context()],
  ["a model of another provider", context({ provider: "other", api: "openai-responses", compat: {} })],
])("with %s, every item says that it does not apply", async (_case, ctx) => {
  const reason = "does not apply, because the current model is not from CLIProxyAPI";
  const status = await inspectStatus(ctx);
  expect(instructionsStatus(status)).toEqual([`Developer instructions: ${reason}`]);
  expect(cacheStatus(status)).toEqual([`Prompt cache: ${reason}`]);
  expect(protocolStatus(status)).toEqual([`Protocol of the current model: ${reason}`]);
  expect(effortUpdatesStatus(status)).toEqual([`Thinking level updates: ${reason}`]);
  expect(grammarToolsStatus(status)).toEqual([`Native grammar tools: ${reason}`]);
  expect(limitsStatus(status)).toEqual([`Limits and input types: ${reason}`]);
  expect(realModelStatus(status)).toEqual([]);
  expect(transportStatus(status)).toEqual([`Transport: ${reason}`]);
});

const NOT_ANNOUNCED = "CLIProxyAPI does not announce WebSockets for this model";
const MODEL_OFF = '"modelOverrides" in the OMP model settings turns WebSockets off for this model';
const SETTING_OFF =
  '"OpenAI Responses WebSockets" is off in OMP. To turn it on, open /settings and choose Providers. It also affects other providers';
const ALLOWED =
  "WebSocket is allowed. If OMP cannot open one, it can go back to SSE, which is not visible here";
const NOT_LISTED = "unknown, because no matching model in a usable list can be confirmed";
const MIXED_PAIR = { thinking: { effortRouting: { off: "plain", low: "socket" } } };

test.each<[string, boolean | undefined, string, object?, string?]>([
  [ALLOWED, true, "socket"],
  [`SSE, because ${SETTING_OFF}`, false, "socket"],
  // The preference of the model does not outweigh the setting.
  [`SSE, because ${SETTING_OFF}`, false, "socket", { preferWebsockets: true }],
  [`SSE, because ${MODEL_OFF}`, true, "socket", { preferWebsockets: false }],
  [`SSE, because ${NOT_ANNOUNCED}`, true, "plain", { preferWebsockets: true }],
  [`SSE, because ${NOT_ANNOUNCED}, and ${SETTING_OFF}`, false, "plain"],
  ["SSE or WebSocket, because the OMP setting could not be read", undefined, "socket"],
  // One reason that is certain is enough.
  [`SSE, because ${NOT_ANNOUNCED}`, undefined, "plain"],
  [NOT_LISTED, true, "removed"],
  [NOT_LISTED, true, "constructor"],
  ["SSE, because only the OpenAI Responses protocol", true, "chat", { api: "openai-completions" }],
  [ALLOWED, true, "pair", MIXED_PAIR, "low"],
  [`SSE, because ${NOT_ANNOUNCED}`, true, "pair", MIXED_PAIR, "off"],
])("transport: %s (setting %p, %s, %j, level %p)", async (state, setting, id, ...[changes, level]) => {
  const binding = createBinding("http://127.0.0.1:1", KEY);
  profile.write(CONFIG, { baseUrl: "http://127.0.0.1:1", binding });
  const plain = { api: "openai-responses", websockets: false, grammarTools: false };
  const rows = {
    plain,
    socket: { ...plain, websockets: true },
    chat: { ...plain, api: "openai-completions" },
  };
  profile.write(SNAPSHOT, { digest: binding.digest, mode: "default", fetchedAt: "2026-01-01", rows });
  const settings =
    setting === undefined ? undefined : Settings.isolated({ "providers.openaiResponsesWebsockets": setting });
  const [line] = transportStatus(
    await withActiveSettings(settings, () => inspectStatus(own({}, { id, ...changes }), level)),
  );
  expect(line).toStartWith(`Transport: ${state}`);
});

test.each([
  ["on, system instructions are sent as developer messages", own({ uncachedInstructions: true })],
  ['off, system instructions are sent in the "instructions" field', own({ uncachedInstructions: false })],
  // Set by the user in modelOverrides. OMP then uses the role for reasoning models only.
  ["on, ", own({ supportsDeveloperRole: true }, { reasoning: true })],
  ["off, ", own({ supportsDeveloperRole: true })],
  ["do not apply to the protocol of this model", own({}, { api: "anthropic-messages" })],
])("developer instructions: %s", async (state, ctx) => {
  const [line] = instructionsStatus(await inspectStatus(ctx));
  expect(line).toStartWith(`Developer instructions: ${state}`);
});

const UPDATES = { supportsConfigurationUpdate: true };

test.each([
  ["on, OMP can send a new level as an update", own(UPDATES, { reasoning: true })],
  ["off, ", own({ supportsConfigurationUpdate: false }, { reasoning: true })],
  ["do not apply, because the model has no thinking levels", own(UPDATES)],
  [
    "do not apply to the protocol of this model",
    own(UPDATES, { reasoning: true, api: "openai-completions" }),
  ],
])("thinking level updates: %s", async (state, ctx) => {
  const [line] = effortUpdatesStatus(
    await withActiveSettings(Settings.isolated({}), () => inspectStatus(ctx)),
  );
  expect(line).toStartWith(`Thinking level updates: ${state}`);
});

const ON = "on, OMP tools with a grammar are sent in their native format";
const OFF = "off, CLIProxyAPI does not announce them for this model, so all tools are sent as functions";
const UNKNOWN = "unknown, because no matching model in a usable list can be confirmed";
const NATIVE = { api: "openai-responses", websockets: false, grammarTools: true };

test.each<[string, string, object?]>([
  [ON, "native"],
  [OFF, "plain"],
  // Only the saved list decides, not what OMP knows about the model.
  [OFF, "plain", { applyPatchToolType: "freeform" }],
  ["do not apply to the protocol of this model", "native", { api: "anthropic-messages" }],
  [UNKNOWN, "removed"],
  [UNKNOWN, "constructor"],
])("native grammar tools: %s (%s, %j)", async (state, id, ...[changes]) => {
  const binding = createBinding("http://127.0.0.1:1", KEY);
  profile.write(CONFIG, { baseUrl: "http://127.0.0.1:1", binding });
  const rows = { native: NATIVE, plain: { ...NATIVE, grammarTools: false } };
  profile.write(SNAPSHOT, { digest: binding.digest, mode: "default", fetchedAt: "2026-01-01", rows });
  expect(grammarToolsStatus(await inspectStatus(own({}, { id, ...changes })))).toEqual([
    `Native grammar tools: ${state}`,
  ]);
});

test("without a usable model list the state of native grammar tools is unknown", async () => {
  const status = async () => grammarToolsStatus(await inspectStatus(own({}, { id: "native" })));
  const unknown = [`Native grammar tools: ${UNKNOWN}`];
  expect(await status()).toEqual(unknown);
  // The connection line of the status explains damaged settings, so this one must not take its place.
  profile.write(CONFIG, "{");
  expect(await status()).toEqual(unknown);
  const binding = createBinding("http://127.0.0.1:1", KEY);
  profile.write(CONFIG, { baseUrl: "http://127.0.0.1:1", binding });
  profile.write(SNAPSHOT, {
    digest: "other",
    mode: "default",
    fetchedAt: "2026-01-01",
    rows: { native: NATIVE },
  });
  expect(await status()).toEqual(unknown);
});

test("a cache setting that cannot be read is not guessed", async () => {
  expect(cacheStatus(await inspectStatus(own({})))).toEqual([
    "Prompt cache: unknown, the OMP setting could not be read",
  ]);
});

test("a variable with the name of the saved key is named as the reason, because a new sign-in would not help", async () => {
  const authStorage = {
    keys: { peek: async () => process.env[KEY] ?? KEY, source: () => ({ kind: "api_key" }) },
    credentials: { get: () => ({ type: "api_key", key: KEY }) },
  };
  const ctx = { modelRegistry: { authStorage } } as unknown as ExtensionCommandContext;
  expect(connectionStatus(await inspectStatus(ctx))[0]).toContain("not confirmed");
  process.env[KEY] = OTHER_KEY;
  expect(connectionStatus(await inspectStatus(ctx))[0]).toContain("Rename the variable");
});

test("only an OMP that is newer than the tested one is called untested", () => {
  expect(describeHost("19.8.14")).toEqual([]);
  for (const version of ["19.8.15", "19.10.0", "20.0.0"]) {
    expect(describeHost(version)).toEqual([expect.stringContaining(`OMP ${version} is untested`)]);
  }
});

test("routing by owner is shown as saved, and as unknown while the settings are damaged", async () => {
  const state = async (settings: unknown) => {
    profile.write(CONFIG, settings);
    return routingStatus(await inspectStatus(context()))[0];
  };
  expect(await state({})).toBe("Routing by model owner: off");
  expect(await state({ routeByModelFamily: true })).toBe("Routing by model owner: on");
  expect(await state("{")).toStartWith("Routing by model owner: unknown");
});

const PAIR = { id: "pair", thinking: { effortRouting: { off: "pair", low: "pair-thinking" } } };

test.each([
  ["off", "pair", OFF, "OpenAI Responses, the default"],
  [undefined, "pair", OFF, "OpenAI Responses, the default"],
  ["low", "pair-thinking", ON, "OpenAI Responses, the default"],
])("for a merged pair at the level %p, the status is about %s", async (level, id, tools, protocol) => {
  const binding = createBinding("http://127.0.0.1:1", KEY);
  profile.write(CONFIG, { baseUrl: "http://127.0.0.1:1", binding });
  const save = (rows: object) =>
    profile.write(SNAPSHOT, { digest: binding.digest, mode: "default", fetchedAt: "2026-01-01", rows });
  const plain = { ...NATIVE, grammarTools: false };
  save({ pair: plain, "pair-thinking": NATIVE });
  const pair = own({}, PAIR);
  const status = await inspectStatus(pair, level);
  const [line = "", ...more] = realModelStatus(status);
  expect(line).toStartWith(`Model asked at the current thinking level: ${id}. `);
  expect(more).toEqual([]);
  expect(grammarToolsStatus(status)).toEqual([`Native grammar tools: ${tools}`]);
  expect(protocolStatus(status)).toEqual([`Protocol of the current model: ${protocol}`]);

  // The other half of the pair does not help, because a request would be refused.
  save({ [id === "pair" ? "pair-thinking" : "pair"]: NATIVE });
  const removed = await inspectStatus(pair, level);
  expect(protocolStatus(removed)[0]).toStartWith("Protocol of the current model: none, ");
  expect(grammarToolsStatus(removed)).toEqual([`Native grammar tools: ${UNKNOWN}`]);
});

test("external thinking can switch the real model and all of its advertised capabilities", async () => {
  const binding = createBinding("http://127.0.0.1:1", KEY);
  profile.write(CONFIG, { baseUrl: "http://127.0.0.1:1", binding });
  const rows = {
    pair: { ...NATIVE, grammarTools: false },
    "pair-thinking": { ...NATIVE, websockets: true, announced: { maxTokens: 1000 } },
  };
  profile.write(SNAPSHOT, { digest: binding.digest, mode: "default", fetchedAt: "2026-01-01", rows });
  const settings = Settings.isolated({
    externalThinking: true,
    "providers.openaiResponsesWebsockets": true,
    "providers.cacheRetention": "none",
  });
  await withActiveSettings(settings, async () => {
    const pair = own(UPDATES, { ...USED, ...PAIR, reasoning: true });
    const status = await inspectStatus(pair, "low");
    expect(realModelStatus(status)[0]).toContain("external thinking");
    expect(transportStatus(status)[0]).toContain("unknown");
    expect(grammarToolsStatus(status)[0]).toContain("unknown");
    expect(limitsStatus(status).join()).not.toContain("announces");
    expect(effortUpdatesStatus(status)[0]).toStartWith("Thinking level updates: off, ");
    expect(realModelStatus(await inspectStatus(pair, "off"))[0]).toContain(": pair.");
  });
});

test("a protocol mismatch cannot borrow flags from another route", async () => {
  const binding = createBinding("http://127.0.0.1:1", KEY);
  profile.write(CONFIG, { baseUrl: "http://127.0.0.1:1", binding });
  const rows = { changed: { ...NATIVE, api: "openai-completions", websockets: true } };
  profile.write(SNAPSHOT, { digest: binding.digest, mode: "family", fetchedAt: "2026-01-01", rows });
  const status = await inspectStatus(own({}, { id: "changed" }));
  expect(transportStatus(status)[0]).toContain("unknown");
  expect(grammarToolsStatus(status)[0]).toContain("unknown");
});

test("a model that stands only for itself has no line about its real ID", async () => {
  const levels = { efforts: ["low", "high"] };
  for (const thinking of [undefined, levels])
    expect(realModelStatus(await inspectStatus(own({}, { id: "native", thinking }), "low"))).toEqual([]);
});

test.each<[string, string, object?]>([
  ["OpenAI Responses, the default", "native"],
  ["OpenAI Chat Completions, because of the model owner (moonshot)", "chat", { api: "openai-completions" }],
  ["none, because the model list no longer contains the model", "removed"],
  ["none, because the model list no longer contains the model", "constructor"],
  ["unclear, because the model list names another protocol", "chat"],
])("protocol of the current model: %s (%s, %j)", async (state, id, ...[changes]) => {
  const binding = createBinding("http://127.0.0.1:1", KEY);
  profile.write(CONFIG, { baseUrl: "http://127.0.0.1:1", binding });
  const rows = { native: NATIVE, chat: { ...NATIVE, api: "openai-completions" } };
  profile.write(SNAPSHOT, { digest: binding.digest, mode: "family", fetchedAt: "2026-01-01", rows });
  const [line] = protocolStatus(await inspectStatus(own({}, { id, ...changes })));
  expect(line).toStartWith(`Protocol of the current model: ${state}`);
});

/** What the status says about the limits of a model whose row in the saved list contains `announced`. */
async function limits(model: object, announced?: unknown, level?: string) {
  const binding = createBinding("http://127.0.0.1:1", KEY);
  profile.write(CONFIG, { baseUrl: "http://127.0.0.1:1", binding });
  const rows = { shown: NATIVE, asked: { ...NATIVE, announced } };
  profile.write(SNAPSHOT, { digest: binding.digest, mode: "default", fetchedAt: "2026-01-01", rows });
  return limitsStatus(await inspectStatus(own({}, { id: "asked", ...USED, ...model }), level));
}

const USED = { contextWindow: 200_000, maxTokens: 5_000, input: ["text"] };
const NOT_COMPARED = [
  "Context window: 200,000 tokens",
  "Output limit: 5,000 tokens",
  "Input types: text",
  "Thinking levels: none to choose from",
];

test("limits that are as CLIProxyAPI announces them need no comparison", async () => {
  expect(await limits({}, USED)).toEqual(NOT_COMPARED);
});

test("limits that differ are compared with what CLIProxyAPI announces", async () => {
  const announced = { contextWindow: 1_000_000, maxTokens: 9_000, input: ["text", "image"] };
  expect(await limits({}, announced)).toEqual([
    "Context window: 200,000 tokens. CLIProxyAPI announces 1,000,000",
    "Output limit: 5,000 tokens. CLIProxyAPI announces 9,000",
    "Input types: text. CLIProxyAPI announces text, image",
    "Thinking levels: none to choose from",
  ]);
});

test.each([
  undefined,
  null,
  "text",
  7,
  [],
  {},
  { contextWindow: "1000", maxTokens: -1, input: "text" },
  { contextWindow: null, maxTokens: 1.5, input: [{}, "video"] },
])("with %j in the saved list there is no comparison, and the list stays usable", async (announced) => {
  expect(await limits({}, announced)).toEqual(NOT_COMPARED);
  expect(protocolStatus(await inspectStatus(own({}, { id: "asked" })))[0]).toContain("OpenAI Responses");
});

test("the larger window, which CLIProxyAPI announces too, is no difference", async () => {
  const [line] = await limits({ contextWindow: 400_000, maxContextWindow: 400_000 }, USED);
  expect(line).toBe("Context window: 400,000 tokens");
});

test("an output limit that requests leave out is marked, unless the protocol needs one", async () => {
  const output = async (api: string) =>
    (await limits({ api, maxTokens: 16_384, omitMaxOutputTokens: true }, {}))[1];
  const omitted = "Output limit: 16,384 tokens, only for OMP itself. Requests name no limit";
  expect(await output("openai-responses")).toBe(omitted);
  expect(await output("openai-completions")).toBe(omitted);
  expect(await output("anthropic-messages")).toBe("Output limit: 16,384 tokens");
});

test("an omitted request limit is still compared to what the service announced", async () => {
  const [, output] = await limits({ maxTokens: 9000, omitMaxOutputTokens: true }, USED);
  expect(output).toContain("Requests name no limit");
  expect(output).toContain("CLIProxyAPI announces 5,000");
});

test("a merged pair is compared with the model that is really asked", async () => {
  const thinking = { efforts: ["low", "high"], effortRouting: { off: "shown", low: "asked", high: "asked" } };
  const pair = { id: "shown", reasoning: true, thinking };
  const announced = { ...USED, contextWindow: 100_000 };
  const [window, , , levels] = await limits(pair, announced, "high");
  expect(window).toBe("Context window: 200,000 tokens. CLIProxyAPI announces 100,000");
  expect(levels).toBe("Thinking levels: low, high");
  // While reasoning is off the other model is asked, and the list says nothing about its limits.
  expect((await limits(pair, announced, "off"))[0]).toBe("Context window: 200,000 tokens");
});
