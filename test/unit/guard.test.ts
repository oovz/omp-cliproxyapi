import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { requireConnection } from "../../src/connection/current.ts";
import { candidateOnly, guardedFetch, sameConnection } from "../../src/http/guarded-fetch.ts";
import { createBinding } from "../../src/profile/binding.ts";
import { selfSigned } from "../bench/certificate.ts";
import { KEY_HEADERS, type Receiver, startReceiver } from "./receiver.ts";
import { CONFIG, KEY, OTHER_KEY, useEmptyProfile } from "./support.ts";

// The confirmed key may only arrive below the confirmed address, and no other key may arrive at all. Every
// refused request is also sent without the guard. It then has to arrive with the key, which shows that the
// receiver would have noticed, and that Bun reads the request in the same way as the guard.

const profile = useEmptyProfile();
const certificate = selfSigned();
let service: Receiver;
let other: Receiver;
let encrypted: Receiver;
let root: string;

beforeAll(async () => {
  [service, other, encrypted] = await Promise.all([
    startReceiver(),
    startReceiver(),
    startReceiver({ tls: certificate }),
  ]);
  root = `${service.url}/team`;
});
afterAll(async () => {
  for (const receiver of [service, other, encrypted]) await receiver[Symbol.asyncDispose]();
});
beforeEach(() => {
  takeArrivals();
  confirm(root);
});

type Call = Parameters<FetchImpl>;

function confirm(address: string) {
  profile.write(CONFIG, { baseUrl: address, binding: createBinding(address, KEY) });
}

/** Everything that arrived anywhere since the last call. */
function takeArrivals() {
  return [service, other, encrypted].flatMap(({ arrivals }) => arrivals.splice(0));
}

async function send(fetchImpl: FetchImpl, [input, init]: Call) {
  await (await fetchImpl(input, init)).text();
  return takeArrivals();
}

const inUse = () => guardedFetch(fetch, sameConnection(requireConnection(KEY)), KEY);

/** `call` must be refused before anything is sent. Returns what arrives without the guard. */
async function refused(call: () => Call, reason: string, guarded = inUse()) {
  await expect(send(guarded, call())).rejects.toThrow(reason);
  expect(takeArrivals()).toEqual([]);
  const arrivals = await send(fetch, call());
  expect(arrivals).toHaveLength(1);
  return arrivals[0];
}

const valueFor = (header: string, key: string) => (/auth/i.test(header) ? `Bearer ${key}` : key);

const SPELLINGS = KEY_HEADERS.flatMap((name) => [
  name,
  name.toUpperCase(),
  name.replace(/\b[a-z]/g, (letter) => letter.toUpperCase()),
]);

const WAYS: [string, (url: string, headers: Record<string, string>) => Call][] = [
  ["a string and an object", (url, headers) => [url, { headers }]],
  ["a string and an array", (url, headers) => [url, { headers: Object.entries(headers) }]],
  ["a string and Headers", (url, headers) => [url, { headers: new Headers(headers) }]],
  ["a URL and an object", (url, headers) => [new URL(url), { headers }]],
  ["a URL and an array", (url, headers) => [new URL(url), { headers: Object.entries(headers) }]],
  ["a URL and Headers", (url, headers) => [new URL(url), { headers: new Headers(headers) }]],
  ["a Request", (url, headers) => [new Request(url, { headers })]],
  ["a Request and options without headers", (url, headers) => [new Request(url, { headers }), {}]],
  [
    "a Request and options with undefined headers",
    (url, headers) => [new Request(url, { headers }), { headers: undefined }],
  ],
  [
    "a Request whose own key is replaced by the options",
    (url, headers) => [new Request(url, { headers: { "x-api-key": "sk-unit-replaced" } }), { headers }],
  ],
];

test.each(WAYS)("%s: every key header is seen in every spelling", async (_name, way) => {
  for (const header of SPELLINGS) {
    const lower = header.toLowerCase();
    const confirmed = { [header]: valueFor(header, KEY) };
    const foreign = { [header]: valueFor(header, OTHER_KEY) };
    const inside = `${root}/v1/models`;
    const allowed = [{ path: "/team/v1/models", keys: { [lower]: confirmed[header] } }];
    expect(await send(inUse(), way(inside, confirmed))).toEqual(allowed as never);

    expect(await refused(() => way(inside, foreign), "not confirmed")).toEqual({
      path: "/team/v1/models",
      keys: { [lower]: foreign[header] ?? "" },
    });
    expect(await refused(() => way(`${other.url}/team/v1/models`, confirmed), "outside")).toEqual({
      path: "/team/v1/models",
      keys: { [lower]: confirmed[header] ?? "" },
    });
  }
});

test("even an unfamiliar credential header or a key in a URL requires the confirmed destination", async () => {
  const path = "/somewhere";
  const seen: string[] = [];
  await using foreign = await startReceiver({
    answer(request) {
      seen.push(String(request.headers["x-future-key"] ?? request.url));
    },
  });
  const url = foreign.url + path;
  const keyHeader = { "x-future-key": `Token ${KEY}` };
  for (const guarded of [inUse(), guardedFetch(fetch, candidateOnly(root, KEY), KEY)]) {
    await expect(send(guarded, [new Request(url, { headers: keyHeader })])).rejects.toThrow("outside");
    await expect(send(guarded, [`${url}?token=${KEY}`])).rejects.toThrow("outside");
    expect(seen).toEqual([]);
    await send(fetch, [new Request(url, { headers: keyHeader })]);
    await send(fetch, [`${url}?token=${KEY}`]);
    expect(seen.splice(0)).toEqual([`Token ${KEY}`, `${path}?token=${KEY}`]);
  }
});

const ALL_CONFIRMED = Object.fromEntries(KEY_HEADERS.map((name) => [name, valueFor(name, KEY)]));

test("several key headers go out together only if every one holds the confirmed key", async () => {
  const url = `${root}/v1/models`;
  expect(await send(inUse(), [url, { headers: ALL_CONFIRMED }])).toEqual([
    { path: "/team/v1/models", keys: ALL_CONFIRMED },
  ]);
  for (const name of KEY_HEADERS) {
    const headers = { ...ALL_CONFIRMED, [name]: valueFor(name, OTHER_KEY) };
    for (const call of [
      (): Call => [url, { headers }],
      (): Call => [new Request(url, { headers })],
      // The options win over the Request, so its confirmed keys do not count.
      (): Call => [new Request(url, { headers: ALL_CONFIRMED }), { headers }],
    ]) {
      expect((await refused(call, "not confirmed"))?.keys).toEqual(headers);
    }
  }
});

const appended = (...values: string[]) => {
  const headers = new Headers();
  for (const value of values) headers.append("Authorization", value);
  return headers;
};
const [MINE, THEIRS] = [`Bearer ${KEY}`, `Bearer ${OTHER_KEY}`];

test.each<[string, NonNullable<RequestInit["headers"]>]>([
  [
    "an array that names the header twice",
    [
      ["authorization", MINE],
      ["Authorization", THEIRS],
    ],
  ],
  [
    "the same array the other way round",
    [
      ["authorization", THEIRS],
      ["Authorization", MINE],
    ],
  ],
  ["an object with two spellings", { authorization: MINE, AUTHORIZATION: THEIRS }],
  ["Headers with an appended value", appended(MINE, THEIRS)],
])("%s does not slip another key past the confirmed one", async (_name, headers) => {
  const arrival = await refused(() => [`${root}/v1/models`, { headers }], "not confirmed");
  expect(arrival?.keys.authorization).toContain(OTHER_KEY);
});

test.each([`Basic ${btoa(`user:${KEY}`)}`, `Token ${KEY}`, "Bearer", OTHER_KEY, `${KEY}x`, KEY.slice(0, -1)])(
  "an authorization that is not exactly the confirmed key is stopped: %s",
  async (authorization) => {
    const arrival = await refused(
      () => [`${root}/v1/models`, { headers: { authorization } }],
      "not confirmed",
    );
    expect(arrival?.keys).toEqual({ authorization });
  },
);

test.each<[string, RequestInit["headers"]]>([
  ["an object", {}],
  ["an array", []],
  ["Headers", new Headers()],
])(
  "a Request with a key and empty options headers, as %s, arrives without the key",
  async (_name, headers) => {
    const url = `${other.url}/anywhere`;
    const request = () => new Request(url, { headers: ALL_CONFIRMED });
    expect(await send(inUse(), [request(), { headers }])).toEqual([{ path: "/anywhere", keys: {} }]);
    // Without those options it is stopped, and would have arrived with every key.
    expect((await refused(() => [request()], "outside"))?.keys).toEqual(ALL_CONFIRMED);
  },
);

/** Each target with the path at which it really arrives. */
const OUTSIDE: [string, () => string, string][] = [
  ["another port", () => `${other.url}/team/v1/models`, "/team/v1/models"],
  [
    "another name of the same machine",
    () => `http://localhost:${service.port}/team/v1/models`,
    "/team/v1/models",
  ],
  ["no path", () => service.url, "/"],
  ["the root without anything below it", () => root, "/team"],
  ["the root with a query", () => `${root}?a=/team/`, "/team?a=/team/"],
  ["a sibling with a longer name", () => `${root}2/v1/models`, "/team2/v1/models"],
  ["a sibling with a path parameter", () => `${root};a/v1/models`, "/team;a/v1/models"],
  ["another case", () => `${service.url}/Team/v1/models`, "/Team/v1/models"],
  // Bun sends this one as if it had a single slash. Refusing it is stricter than necessary, not a gap.
  ["a doubled first slash", () => `${service.url}//team/v1/models`, "/team/v1/models"],
  ["dots", () => `${root}/../v1/models`, "/v1/models"],
  ["dots further down", () => `${root}/v1/../../team2/models`, "/team2/models"],
  ["dots at the end", () => `${root}/..`, "/"],
  ["encoded dots", () => `${root}/%2e%2e/team2/models`, "/team2/models"],
  ["half encoded dots", () => `${root}/.%2E/team2/models`, "/team2/models"],
  ["the other half", () => `${root}/%2E./team2/models`, "/team2/models"],
  ["dots after a backslash", () => `${root}\\..\\team2/models`, "/team2/models"],
  ["dots with a tab in between", () => `${root}/.\t./team2/models`, "/team2/models"],
];

test.each(OUTSIDE)("%s is outside the address", async (_name, target, path) => {
  const headers = { authorization: MINE };
  for (const guarded of [inUse(), guardedFetch(fetch, candidateOnly(root, KEY), KEY)]) {
    // A URL and a Request have the path already resolved, a string has not.
    for (const call of [
      (): Call => [target(), { headers }],
      (): Call => [new URL(target()), { headers }],
      (): Call => [new Request(target(), { headers })],
    ]) {
      expect(await refused(call, "outside", guarded)).toEqual({ path, keys: headers });
    }
  }
});

test("the same host and port with the other scheme is outside the address", async () => {
  const plain = `http://127.0.0.1:${encrypted.port}`;
  confirm(plain);
  const init = { headers: { authorization: MINE }, tls: { ca: certificate.cert } };
  const call = (): Call => [`${encrypted.url}/v1/models`, init];
  for (const guarded of [inUse(), guardedFetch(fetch, candidateOnly(plain, KEY), KEY)]) {
    expect(await refused(call, "outside", guarded)).toEqual({
      path: "/v1/models",
      keys: { authorization: MINE },
    });
  }
});

test.each<[string, () => string, string]>([
  ["dots that stay below the root", () => `${root}/v1/../v1/./models`, "/team/v1/models"],
  ["a doubled slash below the root", () => `${root}//v1/models`, "/team//v1/models"],
  ["dots in the query", () => `${root}/v1/models?a=/../..`, "/team/v1/models?a=/../.."],
  ["another spelling of the host", () => `HTTP://127.1:${service.port}/team/v1/models`, "/team/v1/models"],
])("control: %s arrives", async (_name, target, path) => {
  const headers = { authorization: MINE };
  // A slash at the end of the address makes no difference.
  for (const address of [root, `${root}/`]) {
    for (const guarded of [inUse(), guardedFetch(fetch, candidateOnly(address, KEY), KEY)]) {
      expect(await send(guarded, [target(), { headers }])).toEqual([{ path, keys: headers }]);
    }
  }
});

test("control: an encoded slash inside a name arrives", async () => {
  const headers = { authorization: MINE };
  const arrivals = await send(inUse(), [`${root}/v1beta/models/team%2Fcoder`, { headers }]);
  expect(arrivals).toEqual([{ path: "/team/v1beta/models/team%2Fcoder", keys: headers }]);
});

// A URL keeps `%2f` as part of a name, so these look like paths below the root. A reverse proxy that decodes
// before it picks a service, as nginx does, sees `/team2`. Several proxies in a row can decode several times.
test.each([
  "..%2f",
  "%2e%2e%2f",
  "%2E%2E%2F",
  "..%5c",
  "%2e%2e%5C",
  "v1/..%2f..%2f",
  "v1%2f..%2f..%2f",
  "%252e%252e/",
  "%252e%252e%252f",
  "..%25252f",
  "%25%32%65%25%32%65/",
  ".%2f..%2f",
  "v1/%2e%2f",
  "a%2f%252e%252e%255c",
])("dots that only show up once the path is decoded are outside the address: %s", async (dots) => {
  const headers = { authorization: MINE };
  const call = (): Call => [`${root}/${dots}team2/models`, { headers }];
  const { pathname } = new URL(`${root}/${dots}team2/models`);
  for (const guarded of [inUse(), guardedFetch(fetch, candidateOnly(root, KEY), KEY)]) {
    expect(await refused(call, "outside", guarded)).toEqual({ path: pathname, keys: headers });
  }
});

test.each([
  "v1beta/models/team%2F..coder",
  "v1beta/models/team%2Fcoder..%2Fnext",
  "v1beta/models/...%2Fcoder",
  "v1beta/models/gemini%2e5",
  "v1beta/models/100%25%2Fcoder",
  "v1beta/models/%zz%2Fcoder",
  "v1beta/models/%E6%A8%A1%2Fcoder",
  "v1/models?a=..%2f..%2f",
])("control: an encoded name without dot segments arrives: %s", async (path) => {
  const headers = { authorization: MINE };
  const arrivals = await send(inUse(), [`${root}/${path}`, { headers }]);
  expect(arrivals).toEqual([{ path: `/team/${path}`, keys: headers }]);
});
