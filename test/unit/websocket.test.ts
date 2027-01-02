import { afterEach, beforeEach, expect, test } from "bun:test";
import { setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { modelRow } from "../../src/catalog/models.ts";
import { PLACEHOLDER_BASE_URL, PROVIDER_ID } from "../../src/identity.ts";
import { createBinding } from "../../src/profile/binding.ts";
import { responses } from "../../src/protocols/responses.ts";
import { stream } from "../../src/provider/stream.ts";
import { readAll } from "../bench/http.ts";
import { Handshake, type Receiver, startReceiver } from "./receiver.ts";
import { CONFIG, KEY, SNAPSHOT, useEmptyProfile, useSession } from "./support.ts";

// When a message uses a WebSocket, and what happens around the handshake. Messages run through OMP's own
// dispatch and adapter to a server on loopback.

const MODEL = "team/coder";
const PATH = "/v1/responses";
const MESSAGE: Context = { messages: [{ role: "user", content: "Hello", timestamp: 0 }] };
const ITEM = {
  ...{ id: "m", type: "message", role: "assistant", status: "completed" },
  content: [{ type: "output_text", text: "OK", annotations: [] }],
};
/** `id` must be new for every reply, because OMP ignores what looks like the rest of the previous one. */
const reply = (id: string) => [
  { type: "response.output_item.added", output_index: 0, item: { ...ITEM, content: [] } },
  { type: "response.output_item.done", output_index: 0, item: ITEM },
  { type: "response.completed", response: { id, status: "completed", output: [ITEM] } },
];

const profile = useEmptyProfile();
const session = useSession();
beforeEach(() => {
  setProviderHooks(PROVIDER_ID, { stream });
  setRuntimeProviderRule(PROVIDER_ID, { "supports-websockets": true });
});
afterEach(() => {
  setProviderHooks(PROVIDER_ID, undefined);
  setRuntimeProviderRule(PROVIDER_ID, undefined);
});

/** What a completed sign-in and refresh leave in the profile. */
function connect(root: string, websockets = true, grammarTools = false) {
  const binding = createBinding(root, KEY);
  const rows = { [MODEL]: { api: "openai-responses", websockets, grammarTools } };
  profile.write(CONFIG, { baseUrl: root, binding });
  profile.write(SNAPSHOT, { digest: binding.digest, mode: "default", fetchedAt: "2026-01-01", rows });
}

/** A stand-in for CLIProxyAPI that answers everything, except what `refuse` answers first. */
async function serve(refuse?: (handshake: Handshake) => void) {
  const messages: string[] = [];
  const receiver = await startReceiver({
    answer(_request, response) {
      if (response instanceof Handshake) {
        refuse?.(response);
        if (!response.writableEnded) response.accept((text) => reply(`r${messages.push(text)}`));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of reply("r"))
        response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    },
  });
  return Object.assign(receiver, { messages });
}

const kinds = ({ arrivals }: Receiver) => arrivals.map(({ upgrade }) => (upgrade ? "handshake" : "request"));

/** What OMP passes for a conversation in the main session while its setting for WebSockets is on. */
const conversation = () => ({
  preferWebsockets: true as boolean | undefined,
  providerSessionState: new Map() as SimpleStreamOptions["providerSessionState"],
  sessionId: "session",
});

async function send(options: SimpleStreamOptions = conversation(), changes: object = {}) {
  const row = { ...modelRow(MODEL, {}, responses), ...changes };
  const model = buildModel({ ...row, provider: PROVIDER_ID, baseUrl: PLACEHOLDER_BASE_URL } as never);
  // As in a session, OMP can ask for the key again after a refusal and then looks for another one.
  return streamSimple(model as Model<Api>, MESSAGE, { apiKey: () => KEY, ...options }).result();
}

test("with every condition met, a message uses a WebSocket with the confirmed key and no other", async () => {
  await using cpa = await serve();
  connect(`${cpa.url}/team`);
  const options = { ...conversation(), headers: { "x-goog-api-key": "call", authorization: "Bearer call" } };
  const answer = await send(options, { headers: { AUTHORIZATION: "Bearer model", "X-Api-Key": "model" } });
  expect(answer).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "OK" }] });
  const keys = { authorization: `Bearer ${KEY}` };
  expect(cpa.arrivals).toEqual([{ path: `/team${PATH}`, keys, upgrade: true }]);
  expect(cpa.messages.map((text) => JSON.parse(text))).toMatchObject([
    { type: "response.create", model: MODEL },
  ]);
  expect(session.notices).toEqual([]);
});

test.each<[string, object, { listed?: boolean; changes?: object }?]>([
  ["OMP does not pass its setting", { preferWebsockets: undefined }],
  // The adapter alone would then follow the preference of the model.
  [
    "OMP does not pass its setting and the user wants it for the model",
    { preferWebsockets: undefined },
    { changes: { preferWebsockets: true } },
  ],
  ["the setting is off", { preferWebsockets: false }, { changes: { preferWebsockets: true } }],
  ["the user turned it off for the model", {}, { changes: { preferWebsockets: false } }],
  ["the model list does not announce it", {}, { listed: false }],
  ["there is no session state", { providerSessionState: undefined }],
])("no WebSocket is opened if %s", async (_case, options, { listed = true, changes = {} } = {}) => {
  await using cpa = await serve();
  connect(cpa.url, listed);
  expect(await send({ ...conversation(), ...options }, changes)).toMatchObject({ stopReason: "stop" });
  expect(kinds(cpa)).toEqual(["request"]);
});

test.each<[number, string[]]>([
  [401, ["rejected", "Run /cpa key"]],
  [403, ["HTTP 403", "permissions", '"OpenAI Responses WebSockets"', "other providers"]],
  [301, ["redirect", "/cpa url", "final address"]],
  [307, ["redirect", "/cpa url", "final address"]],
])("a handshake answered with HTTP %i ends the message and tells the user what to do", async (...row) => {
  const [status, advice] = row;
  await using other = await serve();
  await using cpa = await serve((handshake) =>
    handshake.writeHead(status, { location: `${other.url}${PATH}` }).end(),
  );
  connect(cpa.url);
  expect(await send()).toMatchObject({
    ...{ stopReason: "error", errorStatus: status },
    errorMessage: expect.stringContaining(`HTTP ${status}`),
  });
  expect(kinds(cpa)).toEqual(["handshake"]);
  expect(other.arrivals).toEqual([]);
  expect(session.notices).toHaveLength(1);
  for (const part of advice) expect(session.notices[0]).toContain(part);
});

test("other refusals of a handshake speak for themselves", async () => {
  await using cpa = await serve((handshake) => handshake.writeHead(503).end());
  connect(cpa.url);
  expect(await send()).toMatchObject({ stopReason: "error", errorStatus: 503 });
  expect(kinds(cpa)).toEqual(["handshake"]);
  expect(session.notices).toEqual([]);
});

test("an answer after the handshake is not mistaken for a refused one", async () => {
  await using cpa = await startReceiver({
    answer(_request, response) {
      const error = { type: "x", code: "y", message: "websocket is fine, HTTP 403 comes from upstream" };
      if (response instanceof Handshake) response.accept(() => [{ type: "error", status: 403, error }]);
    },
  });
  connect(cpa.url);
  expect(await send()).toMatchObject({ stopReason: "error" });
  expect(kinds(cpa)).toEqual(["handshake"]);
  expect(session.notices).toEqual([]);
});

test.each<[string, (handshake: Handshake) => void]>([
  ...[404, 405, 426, 501].map((status): [string, (handshake: Handshake) => void] => [
    `HTTP ${status}`,
    (handshake) => handshake.writeHead(status).end(),
  ]),
  [
    "a dropped connection",
    (handshake) => {
      handshake.writableEnded = true;
      handshake.socket.destroy();
    },
  ],
])("after %s instead of a WebSocket, the same address gets an ordinary request", async (_case, refuse) => {
  await using cpa = await serve(refuse);
  connect(`${cpa.url}/team`);
  expect(await send()).toMatchObject({ stopReason: "stop" });
  const request = { path: `/team${PATH}`, keys: { authorization: `Bearer ${KEY}` } };
  expect(cpa.arrivals).toEqual([{ ...request, upgrade: true }, request]);
  expect(session.notices).toEqual([]);
});

const CHANGED =
  "The CLIProxyAPI connection changed during this request, so nothing more was sent. Send the message again.";

// OMP opens the WebSocket itself, so this must hold although no request of ours is involved.
test("a change of the connection right before the handshake stops it", async () => {
  await using old = await serve();
  await using current = await serve();
  connect(`${old.url}/team`);
  // Control: whatever OMP does at this point does not stop it by itself.
  expect(await send({ ...conversation(), onPayload: () => undefined })).toMatchObject({ stopReason: "stop" });
  expect(kinds(old)).toEqual(["handshake"]);

  // To another service, and to a parent of the old address with the same key.
  for (const root of [current.url, old.url]) {
    session.notices.length = 0;
    connect(`${old.url}/team`);
    const answer = await send({
      ...conversation(),
      async onPayload() {
        await Bun.sleep(20);
        connect(root);
      },
    });
    expect(answer).toMatchObject({ stopReason: "error", errorMessage: CHANGED });
    expect(session.notices).toEqual([CHANGED]);
  }
  expect([kinds(old), current.arrivals]).toEqual([["handshake"], []]);
});

test("an open WebSocket gets nothing more once the connection changed", async () => {
  await using cpa = await serve();
  connect(cpa.url);
  const options = conversation();
  await send(options);
  await send(options);
  // Control: the second message used the same WebSocket.
  expect([kinds(cpa), cpa.messages.length]).toEqual([["handshake"], 2]);

  const answer = await send({ ...options, onPayload: () => connect(`${cpa.url}/other`) });
  expect(answer).toMatchObject({ stopReason: "error", errorMessage: CHANGED });
  expect([kinds(cpa), cpa.messages.length]).toEqual([["handshake"], 2]);
});

test("after a change of the address with the same key, an open WebSocket is not used again", async () => {
  await using old = await serve();
  await using current = await serve();
  connect(old.url);
  const options = conversation();
  await send(options);
  connect(current.url);
  expect(await send(options)).toMatchObject({ stopReason: "stop" });
  expect([kinds(old), old.messages.length]).toEqual([["handshake"], 1]);
  expect([kinds(current), current.messages.length]).toEqual([["handshake"], 1]);
});

test("what an extension of the user changes in a message is still sent", async () => {
  await using cpa = await serve();
  connect(cpa.url);
  await send({ ...conversation(), onPayload: (payload) => ({ ...(payload as object), user: "changed" }) });
  expect(cpa.messages.map((text) => JSON.parse(text))).toMatchObject([{ user: "changed" }]);
});

test("cancelling during the handshake sends nothing else and is not an error", async () => {
  const cancel = new AbortController();
  await using cpa = await serve((handshake) => {
    handshake.writableEnded = true;
    cancel.abort();
  });
  connect(cpa.url);
  expect(await send({ ...conversation(), signal: cancel.signal })).toMatchObject({ stopReason: "aborted" });
  await Bun.sleep(100);
  expect(kinds(cpa)).toEqual(["handshake"]);
  expect(session.notices).toEqual([]);
});

const EDIT = {
  ...{
    name: "edit",
    description: "",
    parameters: { type: "object", properties: { input: { type: "string" } } },
  },
  customFormat: { syntax: "lark", definition: "start: /.+/" },
};
const NATIVE_CALL = {
  ...{ id: "ctc_1", type: "custom_tool_call", call_id: "call-1", name: "edit" },
  ...{ status: "completed", input: "change" },
};
const LEVELS = { supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] };
const ALL = { websockets: true, grammarTools: true, updates: true };

/** What a request says about the three capabilities, and what it needs for that. */
function facts({ upgrade, body }: { upgrade: boolean; body: string }) {
  const { tools, reasoning, input, previous_response_id } = JSON.parse(body) as {
    previous_response_id?: string;
    tools: { type: string }[];
    reasoning: { effort: string };
    input: { type?: string; reasoning?: { effort: string } }[];
  };
  return {
    transport: upgrade ? "WebSocket" : "SSE",
    /** The reply that the service should go on from. Without one, the request has the whole conversation. */
    after: previous_response_id,
    tool: tools[0]?.type,
    calls: input.flatMap(({ type }) =>
      type?.includes("tool_call") || type?.includes("function_call") ? [type] : [],
    ),
    level: reasoning.effort,
    updates: input.flatMap(({ type, reasoning }) =>
      type === "configuration_update" ? [reasoning?.effort] : [],
    ),
  };
}

const NATIVE = ["custom_tool_call", "custom_tool_call_output"];
const FUNCTION = ["function_call", "function_call_output"];
const ON = { transport: "WebSocket", tool: "custom", level: "low" };

// A conversation with a native call at low, a message at high while one capability is withdrawn, and one more
// after it came back. Each request then differs from the usual one only in that capability.
test.each([
  // A request over SSE has the whole conversation. The open WebSocket then only needs what it has missed.
  [
    "websockets",
    { ...ON, transport: "SSE", calls: NATIVE, updates: ["high"] },
    { ...ON, after: "r2", calls: [], updates: ["high"] },
  ],
  // The old call is converted, and the service must not go on with the native one that it has seen before.
  [
    "grammarTools",
    { ...ON, tool: "function", calls: FUNCTION, updates: ["high"] },
    { ...ON, calls: NATIVE, updates: ["high"] },
  ],
  [
    "updates",
    { ...ON, level: "high", calls: NATIVE, updates: [] },
    { ...ON, calls: NATIVE, updates: ["high"] },
  ],
] as const)(
  "a conversation goes on when only %s is withdrawn, and when it is restored",
  async (name, ...expected) => {
    const received: { upgrade: boolean; body: string }[] = [];
    const answer = (upgrade: boolean, body: string) => {
      const number = received.push({ upgrade, body });
      if (number > 1) return reply(`r${number}`);
      return [
        { type: "response.output_item.added", output_index: 0, item: { ...NATIVE_CALL, input: "" } },
        { type: "response.output_item.done", output_index: 0, item: NATIVE_CALL },
        { type: "response.completed", response: { id: "r1", status: "completed", output: [NATIVE_CALL] } },
      ];
    };
    await using cpa = await startReceiver({
      async answer(request, response) {
        if (response instanceof Handshake) return response.accept((text) => answer(true, text));
        const events = answer(false, (await readAll(request)).toString());
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const event of events)
          response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      },
    });

    const options = { ...conversation(), apiKey: () => KEY };
    const messages: Context["messages"] = [];
    const say = async (capabilities: typeof ALL, level: string, message: Context["messages"][number]) => {
      connect(cpa.url, capabilities.websockets, capabilities.grammarTools);
      const row = modelRow(
        MODEL,
        { ...LEVELS, supports_reasoning_effort_updates: capabilities.updates },
        responses,
      );
      const model = buildModel({ ...row, provider: PROVIDER_ID, baseUrl: PLACEHOLDER_BASE_URL } as never);
      messages.push(message);
      const context = { messages: [...messages], tools: [EDIT] } as Context;
      const answer = await streamSimple(model as Model<Api>, context, {
        ...options,
        reasoning: level as SimpleStreamOptions["reasoning"],
      }).result();
      expect(answer.errorMessage).toBeUndefined();
      messages.push(answer);
      return answer;
    };
    const user = (content: string) => ({ role: "user", content, timestamp: 0 }) as const;

    const { content } = await say(ALL, "low", user("Change it"));
    const [call] = content;
    if (call?.type !== "toolCall") throw new Error("The reply contains no tool call");
    await say(ALL, "low", {
      ...{ role: "toolResult", toolCallId: call.id, toolName: "edit", isError: false, timestamp: 0 },
      content: [{ type: "text", text: "Done" }],
    });
    await say({ ...ALL, [name]: false }, "high", user("Go on"));
    await say(ALL, "high", user("Thanks"));
    expect(received.map(facts)).toEqual([
      { ...ON, calls: [], updates: [] },
      { ...ON, after: "r1", calls: ["custom_tool_call_output"], updates: [] },
      ...expected,
    ] as never);
    expect(kinds(cpa)).toEqual(name === "websockets" ? ["handshake", "request"] : ["handshake"]);
  },
);
