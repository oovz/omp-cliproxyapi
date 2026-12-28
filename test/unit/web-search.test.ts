import { expect, test } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { getGroundedSearchProvider } from "@oh-my-pi/pi-coding-agent/web/search/provider";
import { createBinding } from "../../src/profile/binding.ts";
import { responses } from "../../src/protocols/responses.ts";
import { webSearch } from "../../src/provider/web-search.ts";
import { FOUND, NAMES, PAGE, SEARCHES, type Search, search, searchModel, searchParams } from "./searches.ts";
import { CONFIG, KEY, OTHER_KEY, SNAPSHOT, serve, useEmptyProfile, useSession } from "./support.ts";

// OMP's own web searches behind the hook of the extension, against a server on loopback. Where the key goes
// is in guard-operations.test.ts.

const profile = useEmptyProfile();
const session = useSession();
const each = test.each(NAMES.map((name) => [name, SEARCHES[name]] as [string, Search]));

function connect(root: string, { protocol, model }: Search, ids = [model]) {
  const binding = createBinding(root, KEY);
  const row = { api: protocol.api, websockets: false, grammarTools: false };
  const rows = Object.fromEntries(ids.map((id) => [id, row]));
  profile.write(CONFIG, { baseUrl: root, routeByModelFamily: true, binding });
  profile.write(SNAPSHOT, { digest: binding.digest, mode: "family", fetchedAt: "2026-01-01", rows });
}

/** A stand-in for CLIProxyAPI that keeps what it was sent. */
function serveSearch(reply: () => Response) {
  const bodies: Record<string, unknown>[] = [];
  const headers: Headers[] = [];
  const server = serve(async (_path, request) => {
    headers.push(request.headers);
    bodies.push((await request.json()) as Record<string, unknown>);
    return reply();
  });
  return Object.assign(server, { bodies, headers, paths: () => server.requests.map(({ path }) => path) });
}

each(
  "%s: the search of OMP gets the confirmed address, and no key from the model settings",
  async (...row) => {
    const [, kind] = row;
    await using cpa = serveSearch(() => new Response(kind.reply()));
    connect(`${cpa.url}/team/v1`, kind);
    const headers = { AUTHORIZATION: "Bearer model", "X-Api-Key": "model", "x-kept": "1" };
    const others = { "X-Goog-Api-Key": "model", "cf-aig-authorization": "model" };
    // OMP keeps headers from the model settings either as they are or behind a function.
    for (const changes of [{ headers: { ...headers, ...others } }, {}]) {
      const model = Object.freeze({
        ...searchModel(kind, changes),
        ...("headers" in changes ? {} : { resolveHeaders: async () => ({ ...headers, ...others }) }),
      });
      Object.freeze(model.compat);
      expect(await search(model)).toMatchObject({ answer: FOUND, sources: [PAGE] });
    }
    expect(cpa.paths()).toEqual(Array(2).fill(`/team/v1${kind.path(kind.model)}`));
    for (const received of cpa.headers) {
      expect(received.get(kind.header)?.replace("Bearer ", "")).toBe(KEY);
      expect(received.get("x-kept")).toBe("1");
      for (const name of ["authorization", "x-api-key", "x-goog-api-key", "cf-aig-authorization"])
        expect([name, received.has(name)]).toEqual([name, name === kind.header]);
    }
    expect(session.notices).toEqual([]);
  },
);

each("%s: for merged models, the one picked by the level is checked and asked", async (_name, kind) => {
  await using cpa = serveSearch(() => new Response(kind.reply()));
  const real = `${kind.model}-thinking`;
  const { thinking } = searchModel(kind);
  const effortRouting = { off: kind.model, low: real, high: real };
  const pair = Object.freeze(searchModel(kind, { thinking: { ...thinking, effortRouting } }));
  const asked = (id: string) =>
    kind.header === "x-goog-api-key" ? cpa.paths().at(-1) === kind.path(id) : cpa.bodies.at(-1)?.model === id;
  // The last three are no levels of the model. OMP takes the nearest one, or none.
  for (const [thinkingLevel, id] of [
    [undefined, kind.model],
    ["off", kind.model],
    ["inherit", kind.model],
    ["auto", kind.model],
    ["low", real],
    ["high", real],
    ["max", real],
    ["minimal", real],
  ] as const) {
    const options = { thinkingLevel: thinkingLevel as never };
    connect(cpa.url, kind, [id]);
    await search(pair, options);
    expect([thinkingLevel, asked(id)]).toEqual([thinkingLevel, true]);

    const { length } = cpa.requests;
    connect(cpa.url, kind, [id === real ? kind.model : real]);
    await expect(search(pair, options)).rejects.toThrow("does not contain this model");
    expect(cpa.requests).toHaveLength(length);
  }
});

test.each(["a?b", "a#b", "a%2fb", "a\\b", "../a", "a/../b", "a/..", "."])(
  "a Gemini search with the model ID %j is refused without a request",
  async (ending) => {
    const kind = { ...SEARCHES.Gemini, model: ending };
    await using cpa = serveSearch(() => new Response(kind.reply()));
    connect(cpa.url, kind);
    // OMP offers no search for such a name, so the kind of search is stated here.
    const model = { ...searchModel(kind), webSearch: "gemini" as const };
    const error = await search(model).catch((error) => error);
    expect(error.message).toContain("another alias in CLIProxyAPI");
    expect(session.notices).toEqual([error.message]);
    expect(cpa.requests).toEqual([]);

    // The other protocols do not put the ID into an address.
    const other = { ...SEARCHES.Responses, model: ending };
    await using plain = serveSearch(() => new Response(other.reply()));
    connect(plain.url, other);
    await search({ ...searchModel(other), webSearch: "openai" });
    expect(plain.bodies).toMatchObject([{ model: ending }]);
  },
);

each("%s: a search is stopped if the model list says otherwise", async (_name, kind) => {
  await using cpa = serveSearch(() => new Response(kind.reply()));
  const api = kind.protocol === responses ? "anthropic-messages" : "openai-responses";
  for (const [change, reason] of [
    [{ digest: "other" }, "no CLIProxyAPI model list"],
    [{ rows: {} }, "does not contain this model"],
    [{ rows: { [kind.model]: { api, websockets: false, grammarTools: false } } }, "another protocol"],
  ] as const) {
    connect(cpa.url, kind);
    profile.write(SNAPSHOT, { ...profile.json(SNAPSHOT), ...change });
    session.notices.length = 0;
    await expect(search(searchModel(kind))).rejects.toThrow(reason);
    expect(session.notices).toEqual([expect.stringContaining(reason)]);
  }
  expect(cpa.requests).toEqual([]);
});

each("%s: if OMP no longer has this search, only the search is affected", async (_name, kind) => {
  await using cpa = serveSearch(() => new Response(kind.reply()));
  connect(cpa.url, kind);
  for (const webSearch of ["moved", undefined]) {
    session.notices.length = 0;
    const model = { ...searchModel(kind), webSearch } as never;
    await expect(search(model)).rejects.toThrow("cannot use the web search of this version of OMP");
    expect(session.notices).toHaveLength(1);
  }
  expect(cpa.requests).toEqual([]);
});

const GOOGLE = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/token";

test("Gemini: the links of Google are asked without a key, and their redirect comes back unfollowed", async () => {
  const kind = SEARCHES.Gemini;
  const heads: { method: string; keys: string[] }[] = [];
  let followed = 0;
  await using google = serve((path, { method, headers }) => {
    if (path !== "/link") followed += 1;
    const names = ["authorization", "x-api-key", "x-goog-api-key", "cf-aig-authorization"];
    heads.push({ method, keys: names.filter((name) => headers.has(name)) });
    return new Response(null, { status: 302, headers: { location: `${google.url}/page` } });
  });
  const link = { title: "A page", url: GOOGLE };
  await using cpa = serveSearch(() => new Response(kind.reply({ search: link })));
  connect(cpa.url, kind);
  const answers: number[] = [];
  const toLoopback: FetchImpl = async (input, init) => {
    if (String(input) !== GOOGLE) return fetch(input, init);
    const answer = await fetch(`${google.url}/link`, init);
    answers.push(answer.status);
    return answer;
  };
  const result = await search(searchModel(kind), { fetch: toLoopback });
  // OMP can only know this address from the answer to its request.
  expect(result.sources).toEqual([{ ...link, url: `${google.url}/page` }]);
  expect(heads).toEqual([{ method: "HEAD", keys: [] }]);
  expect([answers, followed]).toEqual([[302], 0]);
  expect(cpa.requests).toHaveLength(1);
  expect(session.notices).toEqual([]);
});

test("Gemini: behind Cloudflare the key is in its own header, and is checked there too", async () => {
  const kind = SEARCHES.Gemini;
  const root = "https://gateway.ai.cloudflare.com/v1/account/gateway/cpa";
  connect(root, kind);
  const sent: { url: string; keys: [string, string][] }[] = [];
  const answer: FetchImpl = async (input, init) => {
    const keys = [...new Headers(init?.headers)].filter(([, value]) => /sk-unit/.test(value));
    sent.push({ url: String(input), keys });
    return new Response(kind.reply());
  };
  await search(searchModel(kind), { fetch: answer });
  const arrived = [{ url: root + kind.path(kind.model), keys: [["cf-aig-authorization", `Bearer ${KEY}`]] }];
  expect(sent).toEqual(arrived as never);

  // Another key than the one at the start, as after a change of the login.
  const params = searchParams(searchModel(kind), { fetch: answer, keys: [OTHER_KEY], timeoutMs: 500 });
  Object.assign(params.modelRegistry, { getApiKey: async () => KEY });
  await expect(webSearch(params)).rejects.toThrow();
  expect(session.notices).toEqual([expect.stringContaining("not confirmed")]);
  expect(sent).toEqual(arrived as never);
});

const upstream = { error: { message: "Reason from upstream", type: "kind", code: "reason" } };

each("%s: an error of the service reaches OMP once and unchanged", async (_name, kind) => {
  for (const [status, body, notice] of [
    [401, { error: "Invalid API key" }, "rejected the API key"],
    [401, upstream],
    [400, upstream],
    [403, upstream],
    [404, upstream],
    [307, ""],
    [200, { error: "no result" }],
  ] as const) {
    await using cpa = serveSearch(() => Response.json(body, { status, headers: { location: "/elsewhere" } }));
    connect(cpa.url, kind);
    session.notices.length = 0;
    const error = await search(searchModel(kind)).catch((error) => error);
    expect(cpa.requests).toHaveLength(1);
    expect(session.notices).toEqual(notice ? [expect.stringContaining(notice)] : []);

    // The same answer without the extension. Its fetch does not follow the redirect either.
    const model = searchModel(kind);
    const alone = await getGroundedSearchProvider(model.webSearch as never);
    const params = searchParams({ ...model, baseUrl: cpa.url + kind.protocol.sending.basePath });
    const fetched: FetchImpl = (input, init) => fetch(input, { ...init, redirect: "manual" });
    const expected = await alone.search({ ...params, fetch: fetched }).catch((error) => error);
    expect(expected).toBeInstanceOf(Error);
    expect([status, error.name, error.message, error.status]).toEqual([
      ...[status, expected.name, expected.message, expected.status],
    ]);
  }
});

each("%s: cancelling ends the request and is not reported as a refusal", async (_name, kind) => {
  const cancel = new AbortController();
  const closed = Promise.withResolvers<void>();
  await using cpa = serve((_path, request) => {
    request.signal.addEventListener("abort", () => closed.resolve());
    cancel.abort();
    return new Promise<Response>(() => {});
  });
  connect(cpa.url, kind);
  await expect(search(searchModel(kind), { signal: cancel.signal })).rejects.toThrow(/abort/i);
  await closed.promise;
  expect(cpa.requests).toHaveLength(1);
  expect(session.notices).toEqual([]);
});
