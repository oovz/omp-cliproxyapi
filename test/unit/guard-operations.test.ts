import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { modelRow } from "../../src/catalog/models.ts";
import { discoverModels } from "../../src/catalog/refresh.ts";
import { beginConnecting, connect } from "../../src/connection/connect.ts";
import { PLACEHOLDER_BASE_URL, PROVIDER_ID } from "../../src/identity.ts";
import { createBinding } from "../../src/profile/binding.ts";
import { providerConflict } from "../../src/profile/models-file.ts";
import { responses } from "../../src/protocols/responses.ts";
import { stream } from "../../src/provider/stream.ts";
import { type Receiver, startReceiver } from "./receiver.ts";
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

// Where the key goes in everything the extension sends: the check of a sign-in, a refresh of the model list
// and a message. Messages run through OMP's own dispatch and adapter.

const MODEL = "team/coder";
const EFFORTS = { supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] };
const LIST = JSON.stringify({ models: [{ slug: MODEL, visibility: "list", ...EFFORTS }] });
const REPLY = [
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
]
  .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  .join("");

/** What a real service would answer, so that a request in the wrong place succeeds instead of failing. */
function succeed(request: IncomingMessage, response: ServerResponse) {
  const message = request.method === "POST";
  response.writeHead(200, { "content-type": message ? "text/event-stream" : "application/json" });
  response.end(message ? REPLY : LIST);
}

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
  answer = succeed;
  for (const { arrivals } of [service, other]) arrivals.length = 0;
  save(`${service.url}/team`, KEY);
});
afterEach(() => setProviderHooks(PROVIDER_ID, undefined));

/** What a completed sign-in leaves in the profile. */
function save(baseUrl: string, key: string) {
  const binding = createBinding(baseUrl, key);
  const row = { api: "openai-responses", websockets: false, grammarTools: false };
  profile.write(CONFIG, { baseUrl, binding });
  profile.write(SNAPSHOT, {
    ...{ digest: binding.digest, mode: "default", fetchedAt: "2026-01-01" },
    rows: { [MODEL]: row },
  });
}

interface Operation {
  path: string;
  /** Rejects with what the user is told if it fails. */
  run(key?: string): Promise<unknown>;
}

const refresh: Operation = { path: "/v1/models?client_version=pi", run: discoverModels };

const signIn: Operation = {
  path: refresh.path,
  run(key = KEY) {
    const { storage } = fakeStorage();
    return connect({ from: beginConnecting(storage), candidates: [`${service.url}/team`], key, storage });
  },
};

const message: Operation = {
  path: "/v1/responses",
  async run(key) {
    const row = modelRow(MODEL, EFFORTS, responses);
    const model = buildModel({ ...row, provider: PROVIDER_ID, baseUrl: PLACEHOLDER_BASE_URL } as never);
    const context = { messages: [{ role: "user" as const, content: "Hello", timestamp: 0 }] };
    const options = { apiKey: key, reasoning: "high" as never };
    const reply = await streamSimple(model, context, options).result();
    if (reply.stopReason !== "stop") throw new Error(reply.errorMessage);
  },
};

const failure = (work: Promise<unknown>): Promise<Error> =>
  work.then(
    () => {
      throw new Error("It succeeded");
    },
    (error) => error,
  );

const withKey = (path: string, key = KEY) => ({ path, keys: { authorization: `Bearer ${key}` } });

const DESTINATIONS: [string, () => Receiver, string][] = [
  ["another port", () => other, "/team/moved"],
  ["another path of the same host", () => service, "/moved"],
  ["another path below the address", () => service, "/team/moved"],
];

for (const [name, operation] of Object.entries({
  "a sign-in": signIn,
  "a refresh": refresh,
  "a message": message,
})) {
  test.each(DESTINATIONS)(`${name} does not follow a redirect to %s`, async (_name, destination, path) => {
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
      expect(service.arrivals).toEqual([withKey(`/team${operation.path}`)]);
      expect(other.arrivals).toEqual([]);

      // Control: whoever follows this answer does arrive there.
      service.arrivals.length = 0;
      await fetch(`${service.url}/team${operation.path}`);
      const followed = [...service.arrivals, ...other.arrivals].map((arrival) => arrival.path);
      expect(followed).toContain(`${path}?key=${KEY}`);
    }
  });
}

const settings = (change: object) => profile.write(CONFIG, { ...profile.json(CONFIG), ...change });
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

for (const [name, operation] of Object.entries({ "a refresh": refresh, "a message": message })) {
  test.each(UNUSABLE)(`with %s, ${name} sends nothing and does not repeat the key`, async (...condition) => {
    const [, prepare, key = KEY] = condition;
    // Control: just before, the same operation arrives with the key.
    await operation.run(KEY);
    const arrived = [withKey(`/team${operation.path}`)];
    expect(service.arrivals).toEqual(arrived);

    prepare();
    const error = await failure(operation.run(key));
    expect(error.message).toMatch(/not confirmed|settings file is damaged/);
    expect(service.arrivals).toEqual(arrived);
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

/** Makes OMP's adapter send a corrected request, which belongs to the same message. */
const REJECTION = JSON.stringify({
  error: { message: 'level "high" not supported, valid levels: low', type: "invalid_request_error" },
});

/** `meanwhile` runs between the first request of a message and the answer that asks for a second one. */
function rejectOnce(meanwhile: () => void) {
  let rejected = false;
  answer = (request, response) => {
    if (rejected) return succeed(request, response);
    rejected = true;
    meanwhile();
    response.writeHead(400, { "content-type": "application/json" }).end(REJECTION);
  };
}

test("control: a message whose first request is rejected sends a second one", async () => {
  rejectOnce(() => {});
  await message.run(KEY);
  expect(service.arrivals).toEqual([withKey("/team/v1/responses"), withKey("/team/v1/responses")]);
});

test.each<[string, () => void, string]>([
  ["to another service", () => save(`${other.url}/team`, OTHER_KEY), "not confirmed"],
  [
    "to another service with the same key",
    () => save(`${other.url}/team`, KEY),
    "changed during this request",
  ],
  // The old address is still below the new one.
  ["to the parent address", () => save(service.url, KEY), "changed during this request"],
  ["to another key", () => save(`${service.url}/team`, OTHER_KEY), "not confirmed"],
  [
    "by signing in again in the same way",
    () => save(`${service.url}/team`, KEY),
    "changed during this request",
  ],
  ["by removing the settings", removeSettings, "not confirmed"],
  ["by damaging the settings", () => profile.write(CONFIG, "{"), "damaged"],
])("a connection changed %s stops the second request of a message", async (_name, change, reason) => {
  rejectOnce(change);
  const error = await failure(message.run(KEY));
  expect(error.message).toContain(reason);
  // For damaged settings the notice also names the path, so the two are not always equal.
  expect(session.notices).toEqual([expect.stringContaining(reason)]);
  expect(service.arrivals).toEqual([withKey("/team/v1/responses")]);
  expect(other.arrivals).toEqual([]);
});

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
    const error = await failure(connect({ from, candidates: [cpa.url], key: KEY, storage }));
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
