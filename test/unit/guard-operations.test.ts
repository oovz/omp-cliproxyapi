import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { getGroundedSearchProvider } from "@oh-my-pi/pi-coding-agent/web/search/provider";
import { modelRow } from "../../src/catalog/models.ts";
import { discoverModels } from "../../src/catalog/refresh.ts";
import { switchRouting } from "../../src/catalog/routing.ts";
import { registerCommands } from "../../src/commands/index.ts";
import { beginConnecting, connect } from "../../src/connection/connect.ts";
import { PLACEHOLDER_BASE_URL, PROVIDER_ID } from "../../src/identity.ts";
import { createBinding } from "../../src/profile/binding.ts";
import { providerConflict } from "../../src/profile/models-file.ts";
import { chat } from "../../src/protocols/chat.ts";
import { gemini } from "../../src/protocols/gemini.ts";
import { messages } from "../../src/protocols/messages.ts";
import type { Protocol } from "../../src/protocols/protocol.ts";
import { responses } from "../../src/protocols/responses.ts";
import { stream } from "../../src/provider/stream.ts";
import { claudeProtocol } from "../bench/upstream-claude.ts";
import { type Arrival, Handshake, type Receiver, startReceiver } from "./receiver.ts";
import {
  FOUND,
  SEARCHES,
  type Search,
  type SearchOptions,
  search,
  searchModel,
  searchParams,
} from "./searches.ts";
import {
  CONFIG,
  fakeStorage,
  KEY,
  OTHER_KEY,
  SNAPSHOT,
  serve,
  useEmptyProfile,
  useSession,
} from "./support.ts";

// Where the key goes in everything the extension sends: the check of a new connection, a refresh of the model list,
// a change of routing, a message of every protocol and every web search. Messages run through OMP's own dispatch
// and adapter, searches through OMP's own search.

const MODEL = "team/coder";
const CHAT_MODEL = "team/writer";
const CLAUDE_MODEL = "team/thinker";
const GEMINI_MODEL = "team/gem";
const SOCKET_MODEL = "team/socket";
const EFFORTS = { supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] };
const LIST = JSON.stringify({ models: [{ slug: MODEL, visibility: "list", ...EFFORTS }] });
const OWNERS = JSON.stringify({ data: [{ id: MODEL, owned_by: "openai" }] });
const CHAT_REPLY = [
  { choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }] },
  { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
]
  .map((chunk) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", ...chunk })}\n\n`)
  .join("");
const REPLY_EVENTS = [
  {
    type: "response.completed",
    response: {
      id: "r",
      status: "completed",
      output: [
        {
          ...{ id: "m", type: "message", role: "assistant", status: "completed" },
          content: [{ type: "output_text", text: "OK", annotations: [] }],
        },
      ],
    },
  },
];
const REPLY = REPLY_EVENTS.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(
  "",
);

const CLAUDE_REPLY = claudeProtocol
  .stream({ model: "upstream", text: "OK", tools: [], inputTokens: 11 })
  .map(({ data }) => data)
  .join("");

/** What a message gets if it does not ask for Responses. */
const REPLIES = { "/chat/completions": CHAT_REPLY, "/messages?beta=true": CLAUDE_REPLY };

const GEMINI_REPLY = `data: ${JSON.stringify({
  candidates: [{ content: { role: "model", parts: [{ text: "OK" }] }, finishReason: "STOP" }],
})}\n\n`;
const GEMINI_CONTINUES = GEMINI_REPLY.replace('"STOP"', '"CONTINUATION","continuationToken":"token-1"');

/** What a real service would answer, so that a request in the wrong place succeeds instead of failing. */
function succeed({ method, url = "" }: IncomingMessage, response: ServerResponse | Handshake) {
  if (response instanceof Handshake) return response.accept(() => REPLY_EVENTS);
  if (searching && method === "POST") return response.end(searching.reply());
  const message = method === "POST";
  response.writeHead(200, { "content-type": message ? "text/event-stream" : "application/json" });
  if (message && url.includes("/v1beta/")) response.end(GEMINI_REPLY);
  else if (message) response.end(Object.entries(REPLIES).find(([path]) => url.endsWith(path))?.[1] ?? REPLY);
  else response.end(url.includes("client_version") ? LIST : OWNERS);
}

/** The search that is running. The path alone does not tell it from a message. */
let searching: Search | undefined;

const profile = useEmptyProfile();
const session = useSession();
let service: Receiver;
let other: Receiver;
/** What `service` answers. */
let answer = succeed;

beforeAll(async () => {
  service = await startReceiver({ answer: (request, response) => answer(request, response) });
  other = await startReceiver({ answer: succeed });
});
afterAll(async () => {
  for (const receiver of [service, other]) await receiver[Symbol.asyncDispose]();
});
beforeEach(() => {
  setProviderHooks(PROVIDER_ID, { stream });
  setRuntimeProviderRule(PROVIDER_ID, { "supports-websockets": true });
  answer = succeed;
  for (const { arrivals } of [service, other]) arrivals.length = 0;
  save(`${service.url}/team`, KEY);
});
afterEach(() => {
  setProviderHooks(PROVIDER_ID, undefined);
  setRuntimeProviderRule(PROVIDER_ID, undefined);
});

/** What a completed sign-in leaves in the profile. */
function save(baseUrl: string, key: string) {
  const binding = createBinding(baseUrl, key);
  const flags = { websockets: false, grammarTools: false };
  profile.write(CONFIG, { baseUrl, binding });
  profile.write(SNAPSHOT, {
    ...{ digest: binding.digest, mode: "default", fetchedAt: "2026-01-01" },
    rows: {
      [MODEL]: { api: "openai-responses", ...flags },
      [CHAT_MODEL]: { api: "openai-completions", ...flags },
      [CLAUDE_MODEL]: { api: "anthropic-messages", ...flags },
      [GEMINI_MODEL]: { api: "google-generative-ai", ...flags },
      [SOCKET_MODEL]: { api: "openai-responses", ...flags, websockets: true },
      ...Object.fromEntries(
        Object.values(SEARCHES).map(({ model, protocol }) => [model, { api: protocol.api, ...flags }]),
      ),
    },
  });
}

interface Operation {
  /** Every request of it, in alphabetical order. */
  paths: string[];
  /** Settings that it needs. */
  settings?: object;
  /** It starts with the handshake of a WebSocket. */
  upgrade?: true;
  /** Makes OMP's adapter send a corrected request for the same message, if the usual reason does not. */
  rejection?: string;
  /** The same for an adapter that corrects nothing: a reply that it asks the rest of. */
  continues?: string;
  /** Where the key is, if it is not in the usual header. */
  keys?: Record<string, string>;
  /** Rejects with what the user is told if it fails. */
  run(key?: string): Promise<unknown>;
}

const refresh: Operation = { paths: ["/v1/models?client_version=pi"], run: discoverModels };

const signIn: Operation = {
  paths: refresh.paths,
  run(key = KEY) {
    const { storage } = fakeStorage();
    return connect({ from: beginConnecting(storage), address: `${service.url}/team`, key, storage });
  },
};

/** `/cpa <input>` after a sign-in at another path of the same service. */
const command = (input: () => string, choice?: string): Operation => ({
  paths: refresh.paths,
  async run(key = KEY) {
    const before = `${service.url}/before`;
    settings(
      input() === "key"
        ? { baseUrl: `${service.url}/team`, binding: createBinding(`${service.url}/team`, OTHER_KEY) }
        : { baseUrl: before, binding: createBinding(before, KEY) },
    );
    let handler = async (_input: string, _ctx: object) => {};
    registerCommands({
      registerCommand: (_name: string, registered: { handler: typeof handler }) => {
        handler = registered.handler;
      },
    } as never);
    const told: string[] = [];
    const ui = {
      notify: (text: string) => told.push(text),
      select: async () => choice,
      input: async () => key,
    };
    const saved = { type: "api_key", key: KEY };
    const { storage } = fakeStorage();
    Object.assign(storage.keys, { peek: async () => KEY });
    Object.assign(storage.credentials, { list: () => [{ credential: saved }] });
    await handler(input(), { hasUI: true, ui, modelRegistry: { authStorage: storage } });
    throw new Error(told.at(-1));
  },
});

const byOwner = (operation: Operation): Operation => ({
  ...operation,
  paths: ["/v1/models", ...operation.paths],
  settings: { routeByModelFamily: true },
});

/** Where OMP keeps the key, and what makes it refresh. */
const hostWith = (key: string) => ({
  modelRegistry: {
    authStorage: { keys: { peek: async () => key } },
    refreshDiscoverableProviders: () => discoverModels(key),
    getProviderModels: () => [],
    getProviderDiscoveryState: () => ({ status: "ok" }),
  } as never,
});

const routingOff: Operation = {
  paths: refresh.paths,
  settings: { routeByModelFamily: true },
  run: (key = KEY) => switchRouting(hostWith(key), "default"),
};
const routingOn: Operation = {
  paths: byOwner(refresh).paths,
  run: (key = KEY) => switchRouting(hostWith(key), "family"),
};

const messageTo = (
  id: string,
  protocol: Protocol,
  path: string,
  { upgrade, rejection }: Pick<Operation, "upgrade" | "rejection"> = {},
): Operation => ({
  ...{ paths: [path], upgrade, rejection },
  async run(key) {
    const row = modelRow(id, EFFORTS, protocol);
    const model = buildModel({
      ...{ ...row, provider: PROVIDER_ID, baseUrl: PLACEHOLDER_BASE_URL },
      // OMP adds this to every Messages model of a custom provider.
      ...(protocol === messages ? { isOAuth: true } : {}),
    } as never);
    const context = { messages: [{ role: "user" as const, content: "Hello", timestamp: 0 }] };
    // What OMP passes for a conversation while its setting for WebSockets is on.
    const socket = upgrade && { preferWebsockets: true, providerSessionState: new Map(), sessionId: "s" };
    const options = { apiKey: key, reasoning: "high" as never, ...socket };
    const reply = await streamSimple(model, context, options).result();
    if (reply.stopReason !== "stop") throw new Error(reply.errorMessage);
  },
});
const message = messageTo(MODEL, responses, "/v1/responses");

const MESSAGES = {
  "a message": message,
  "a Chat message": messageTo(CHAT_MODEL, chat, "/v1/chat/completions"),
  "a Messages message": messageTo(CLAUDE_MODEL, messages, "/v1/messages?beta=true", {
    rejection: "cache_control: Extra inputs are not permitted",
  }),
  "a Gemini message": {
    ...messageTo(GEMINI_MODEL, gemini, "/v1beta/models/team/gem:streamGenerateContent?alt=sse"),
    ...{ keys: { "x-goog-api-key": KEY }, continues: GEMINI_CONTINUES },
  },
  "a message over a WebSocket": messageTo(SOCKET_MODEL, responses, "/v1/responses", { upgrade: true }),
};

interface SearchOperation extends Operation {
  run(key?: string, options?: SearchOptions): Promise<void>;
}
const searchFor = (kind: Search): SearchOperation => ({
  paths: [kind.path(kind.model)],
  keys: { [kind.header]: kind.header === "authorization" ? `Bearer ${KEY}` : KEY },
  async run(key, options) {
    searching = kind;
    try {
      const { answer } = await search(searchModel(kind), { keys: [key], ...options });
      expect(answer).toBe(FOUND);
    } finally {
      searching = undefined;
    }
  },
});
const WEB_SEARCHES = {
  "a Responses search": searchFor(SEARCHES.Responses),
  "a Messages search": searchFor(SEARCHES.Messages),
  "a Gemini search": searchFor(SEARCHES.Gemini),
};
const REFRESHES = { "a refresh": refresh, "a refresh with routing by owner": byOwner(refresh) };
const SWITCHES = { "turning routing on": routingOn, "turning routing off": routingOff };
const SIGN_INS = { "a sign-in": signIn, "a sign-in with routing by owner": byOwner(signIn) };

const CHANGES_BY_COMMAND = {
  "/cpa url with the saved key": command(() => `url ${service.url}/team`, "Keep the current key"),
  "/cpa url with a new key": command(() => `url ${service.url}/team`, "Enter a new key"),
  "/cpa url with routing by owner": byOwner(command(() => `url ${service.url}/team`, "Keep the current key")),
  "/cpa key": command(() => "key"),
};

const failure = (work: Promise<unknown>): Promise<Error> =>
  work.then(
    () => {
      throw new Error("It succeeded");
    },
    (error) => error,
  );

/** Requests of one operation can arrive in any order. */
const arrived = ({ arrivals }: Receiver) => arrivals.toSorted((a, b) => (a.path < b.path ? -1 : 1));
const expected = ({ paths, upgrade, keys = { authorization: `Bearer ${KEY}` } }: Operation) =>
  paths.map((path): Arrival => ({ path: `/team${path}`, keys, ...(upgrade && { upgrade }) }));
const settings = (change: object) => profile.write(CONFIG, { ...profile.json(CONFIG), ...change });

const DESTINATIONS: [string, () => Receiver, string][] = [
  ["another port", () => other, "/team/moved"],
  ["another path of the same host", () => service, "/moved"],
  ["another path below the address", () => service, "/team/moved"],
];

for (const [name, operation] of Object.entries({
  ...SIGN_INS,
  ...CHANGES_BY_COMMAND,
  ...REFRESHES,
  ...SWITCHES,
  ...MESSAGES,
  ...WEB_SEARCHES,
})) {
  test.each(DESTINATIONS)(`${name} does not follow a redirect to %s`, async (_name, destination, path) => {
    settings(operation.settings ?? {});
    for (const status of [301, 302, 303, 307, 308]) {
      answer = (request, response) => {
        if (request.url?.startsWith(path)) return succeed(request, response);
        // The key in the target address must not end up in what the user reads either.
        const location = `${destination().url}${path}?key=${KEY}`;
        response.writeHead(status, { location }).end("Moved");
      };
      for (const { arrivals } of [service, other]) arrivals.length = 0;
      const error = await failure(operation.run(KEY));
      expect(error.message).toContain(String(status));
      expect([error.message, ...session.notices].join()).not.toContain(KEY);
      expect(arrived(service)).toEqual(expected(operation));
      expect(other.arrivals).toEqual([]);

      // Control: whoever follows this answer does arrive there.
      for (const requested of operation.paths) {
        for (const { arrivals } of [service, other]) arrivals.length = 0;
        await fetch(`${service.url}/team${requested}`);
        const followed = [...service.arrivals, ...other.arrivals].map((arrival) => arrival.path);
        expect(followed).toContain(`${path}?key=${KEY}`);
      }
    }
  });
}

const removeSettings = () => rmSync(profile.path(CONFIG));

/** Everything that makes the saved key unusable, with the key that OMP then offers. */
const UNUSABLE: [string, () => void, (string | undefined)?][] = [
  ["another key", () => {}, OTHER_KEY],
  ["the address of another running service", () => settings({ baseUrl: `${other.url}/team` })],
  ["a different path", () => settings({ baseUrl: `${service.url}/Team` })],
  ["no settings file", removeSettings],
  ["settings without a confirmation", () => settings({ binding: undefined })],
  ["a confirmation of another address", () => settings({ binding: createBinding(other.url, KEY) })],
  ["a damaged settings file", () => profile.write(CONFIG, `{ "baseUrl": "${service.url}/team", ${KEY}`)],
  ["an empty settings file", () => profile.write(CONFIG, "")],
  ["an address with a password", () => settings({ baseUrl: `http://${KEY}:${KEY}@127.0.0.1:${other.port}` })],
  ["an address of the wrong type", () => settings({ baseUrl: [`${other.url}/team`] })],
  ["a confirmation of the wrong type", () => settings({ binding: KEY })],
];

for (const [name, operation] of Object.entries({ ...REFRESHES, ...MESSAGES, ...WEB_SEARCHES })) {
  test.each(UNUSABLE)(`with %s, ${name} sends nothing and does not repeat the key`, async (...condition) => {
    const [, prepare, key = KEY] = condition;
    settings(operation.settings ?? {});
    // Control: just before, the same operation arrives with the key.
    await operation.run(KEY);
    expect(arrived(service)).toEqual(expected(operation));

    prepare();
    const error = await failure(operation.run(key));
    expect(error.message).toMatch(/not confirmed|settings file is damaged/);
    expect(arrived(service)).toEqual(expected(operation));
    expect(other.arrivals).toEqual([]);
    const told = [error.message, ...session.notices].join();
    for (const secret of [KEY, OTHER_KEY]) expect(told).not.toContain(secret);
  });
}

test("without a key nothing is sent", async () => {
  expect(await discoverModels(undefined)).toEqual([]);
  expect((await failure(message.run(undefined))).message).toContain("not connected");
  expect([...service.arrivals, ...other.arrivals]).toEqual([]);
  await message.run(KEY);
  expect(service.arrivals).toHaveLength(1);
});

/**
 * `meanwhile` runs between the first request of a message and the answer that asks for a second one. After a
 * handshake that is the same message without a WebSocket.
 */
function rejectOnce({ rejection, continues }: Operation, meanwhile: () => void) {
  const message = rejection ?? 'level "high" not supported, valid levels: low';
  const body = JSON.stringify({ error: { message, type: "invalid_request_error" } });
  let rejected = false;
  answer = (request, response) => {
    if (rejected) return succeed(request, response);
    rejected = true;
    meanwhile();
    if (response instanceof Handshake) response.writeHead(405).end();
    else if (continues) response.writeHead(200, { "content-type": "text/event-stream" }).end(continues);
    else response.writeHead(400, { "content-type": "application/json" }).end(body);
  };
}

const CHANGES: [string, () => void, string][] = [
  ["to another service", () => save(`${other.url}/team`, OTHER_KEY), "changed during this request"],
  [
    "to another service with the same key",
    () => save(`${other.url}/team`, KEY),
    "changed during this request",
  ],
  // The old address is still below the new one.
  ["to the parent address", () => save(service.url, KEY), "changed during this request"],
  ["to another key", () => save(`${service.url}/team`, OTHER_KEY), "changed during this request"],
  [
    "by signing in again in the same way",
    () => save(`${service.url}/team`, KEY),
    "changed during this request",
  ],
  ["by removing the settings", removeSettings, "not confirmed"],
  ["by damaging the settings", () => profile.write(CONFIG, "{"), "damaged"],
];

for (const [name, operation] of Object.entries(SWITCHES)) {
  test.each(UNUSABLE)(`with %s, ${name} sends nothing`, async (_name, prepare, key = KEY) => {
    settings(operation.settings ?? {});
    // Damaged settings are an error. Otherwise only the setting is saved, for the next sign-in.
    prepare();
    const told = await operation.run(key).then(String, (error) => error.message);
    expect(told).toMatch(/^false$|settings file is damaged/);
    expect([...service.arrivals, ...other.arrivals]).toEqual([]);
    for (const secret of [KEY, OTHER_KEY]) expect(told).not.toContain(secret);
  });

  test.each(CHANGES)(`a connection changed %s during ${name} stays as it is`, async (_name, change) => {
    settings(operation.settings ?? {});
    let changed: string | undefined;
    answer = (request, response) => {
      if (changed === undefined) {
        change();
        changed = profile.read(CONFIG) ?? "";
      }
      succeed(request, response);
    };
    await failure(operation.run(KEY));
    expect(profile.read(CONFIG) ?? "").toBe(changed ?? "never asked");
    expect(arrived(service)).toEqual(expected(operation));
    expect(other.arrivals).toEqual([]);
  });
}

for (const [name, operation] of Object.entries(MESSAGES)) {
  test(`control: ${name} whose first answer asks for a second request sends it`, async () => {
    rejectOnce(operation, () => {});
    await operation.run(KEY);
    expect(service.arrivals).toEqual([
      ...expected(operation),
      ...expected({ ...operation, upgrade: undefined }),
    ]);
  });

  test.each(CHANGES)(
    `a connection changed %s stops the second request of ${name}`,
    async (_name, change, reason) => {
      rejectOnce(operation, change);
      const error = await failure(operation.run(KEY));
      expect(error.message).toContain(reason);
      // For damaged settings the notice also names the path, so the two are not always equal.
      expect(session.notices).toEqual([expect.stringContaining(reason)]);
      expect(service.arrivals).toEqual(expected(operation));
      expect(other.arrivals).toEqual([]);
    },
    // OMP's Gemini adapter waits 3.5 seconds in total before it gives up.
    15_000,
  );
}

for (const [name, operation] of Object.entries(WEB_SEARCHES)) {
  // OMP's Gemini search repeats what fails, also a refusal, for seven seconds. The notice comes at once.
  const limit = name === "a Gemini search" ? { timeoutMs: 300 } : {};

  test.each(CHANGES)(
    `a connection changed %s stops ${name} that has begun`,
    async (_name, change, reason) => {
      let changes = 0;
      const onKey = () => {
        changes += 1;
        change();
      };
      await failure(operation.run(KEY, { onKey, ...limit }));
      expect(changes).toBe(1);
      expect(session.notices).toEqual([expect.stringContaining(reason)]);
      expect([...service.arrivals, ...other.arrivals]).toEqual([]);
    },
  );

  test(`after a 401, ${name} does not send the key of another login`, async () => {
    answer = (_request, response) => response.writeHead(401).end("{}");
    const keys = [KEY, OTHER_KEY];
    await failure(operation.run(KEY, { keys, ...limit }));
    expect(arrived(service)).toEqual(expected(operation));
    expect(session.notices).toEqual([expect.stringContaining("not confirmed")]);

    // Control: OMP alone sends both keys to the same address.
    service.arrivals.length = 0;
    const kind = Object.values(SEARCHES).find((kind) => operation.paths[0] === kind.path(kind.model));
    if (!kind) throw new Error("There is no such search");
    const model = searchModel(kind);
    const engine = await getGroundedSearchProvider(model.webSearch as never);
    const direct = { ...model, baseUrl: `${service.url}/team${kind.protocol.sending.basePath}` };
    await failure(engine.search(searchParams(direct, { keys })));
    expect(service.arrivals.map(({ keys }) => keys[kind.header]?.replace("Bearer ", ""))).toEqual(keys);
  });
}

test("a refused Gemini search names the reason in the end and tells the user only once", async () => {
  const change = () => save(`${other.url}/team`, OTHER_KEY);
  const error = await failure(WEB_SEARCHES["a Gemini search"].run(KEY, { onKey: change }));
  expect(error.name).toBe("Refusal");
  expect(session.notices).toEqual([error.message]);
  expect([...service.arrivals, ...other.arrivals]).toEqual([]);
}, 15_000);

for (const [name, change, reason] of [["by nothing", undefined, ""], ...CHANGES] as const) {
  test(`a Gemini search that OMP repeats checks a connection changed ${name} again`, async () => {
    const operation = WEB_SEARCHES["a Gemini search"];
    let requests = 0;
    answer = (request, response) => {
      requests += 1;
      if (requests > 1) return succeed(request, response);
      change?.();
      response.writeHead(503, { "retry-after-ms": "20" }).end("{}");
    };
    if (change) {
      await failure(operation.run(KEY, { timeoutMs: 300 }));
      expect(session.notices).toEqual([expect.stringContaining(reason)]);
    } else {
      await operation.run(KEY);
    }
    expect(service.arrivals).toEqual(Array(change ? 1 : 2).fill(expected(operation)[0]));
    expect(other.arrivals).toEqual([]);
  });
}

test("a failed sign-in never repeats the key, whatever the service answers", async () => {
  const echo = `sent ${KEY}`;
  for (const [status, body] of [
    [200, echo],
    [200, JSON.stringify({ data: [echo] })],
    [401, JSON.stringify({ error: "Invalid API key" })],
    [401, JSON.stringify({ error: echo })],
    [403, echo],
    [404, echo],
    [429, echo],
    [500, echo],
  ] as const) {
    await using cpa = serve(() => new Response(body, { status, statusText: echo }));
    const { storage } = fakeStorage();
    const from = beginConnecting(storage);
    const error = await failure(connect({ from, address: cpa.url, key: KEY, storage }));
    expect(error.name).toBe("Refusal");
    // The service did get the key and did send it back.
    expect(cpa.requests).toMatchObject([{ key: `Bearer ${KEY}` }]);
    expect(error.message).not.toContain(KEY);
  }
});

test.each([
  ["models.yml", `providers:\n  cliproxyapi:\n    apiKey: "${KEY}\n`],
  ["models.yaml", `providers:\n  cliproxyapi:\n    apiKey: @${KEY}\n`],
  ["models.yml", `providers:\n  cliproxyapi: ${KEY}\n`],
  ["models.json", `{ "providers": { "cliproxyapi": { "apiKey": "${KEY}" "models": [] } } }`],
])("a damaged %s that contains the key is reported without it: %j", (name, content) => {
  profile.write(name, content);
  const text = providerConflict() ?? "";
  expect(text).toContain("cannot be read");
  expect(text).not.toContain(KEY);
});

// The parser's own message quotes the text it stumbled over.
test("a models.json in which the key has no quotes is reported without the key", () => {
  profile.write("models.json", `{ "providers": { "cliproxyapi": { "apiKey": ${KEY} } } }`);
  expect(providerConflict()).not.toContain(KEY);
});
