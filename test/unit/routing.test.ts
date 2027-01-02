import { expect, test } from "bun:test";
import { describeCatalogs } from "../../src/catalog/models.ts";
import { discoverModels, type RefreshResult } from "../../src/catalog/refresh.ts";
import { beginConnecting, connect } from "../../src/connection/connect.ts";
import { requireConnection } from "../../src/connection/current.ts";
import { CONFIG, catalog, fakeStorage, KEY, OTHER_KEY, SNAPSHOT, serve, useEmptyProfile } from "./support.ts";

const profile = useEmptyProfile();

const MODEL = "team/coder";
const RESPONSES = "openai-responses";
const CHAT = "openai-completions";

/** The protocol of each listed model, by its ID. `ownership` is missing unless routing by owner is on. */
function protocols(ids: string[], ownership?: Record<string, unknown>[]) {
  const enhanced = ids.map((slug) => ({ slug, visibility: "list" }));
  const { models, rows } = describeCatalogs({ fetchedAt: "2026-01-01T00:00:00.000Z", enhanced, ownership });
  const shown = Object.fromEntries(models.map(({ id, api }) => [id, api as string]));
  // What OMP shows and what sending checks are always the same.
  expect(Object.fromEntries(Object.entries(rows).map(([id, { api }]) => [id, api]))).toEqual(shown);
  return shown;
}

const owned = (...owners: unknown[]) => owners.map((owned_by) => ({ id: MODEL, owned_by }));

test.each<[string, Record<string, unknown>[], string]>([
  ["the owner with a protocol of its own", owned("moonshot"), CHAT],
  ["the same owner twice", owned("moonshot", "moonshot"), CHAT],
  ["openai", owned("openai"), RESPONSES],
  ["xai", owned("xai"), RESPONSES],
  ["an unknown owner", owned("somebody"), RESPONSES],
  ["another spelling of a known owner", owned("Moonshot"), RESPONSES],
  ["a longer name", owned("moonshot-proxy"), RESPONSES],
  ["a name with a space", owned("moonshot "), RESPONSES],
  ["an empty owner", owned(""), RESPONSES],
  ["no owner", [{ id: MODEL }], RESPONSES],
  ["an owner that is not a text", owned(["moonshot"]), RESPONSES],
  ["two owners", owned("moonshot", "openai"), RESPONSES],
  ["two owners the other way round", owned("openai", "moonshot"), RESPONSES],
  ["two owners, one of them twice", owned("moonshot", "openai", "moonshot"), RESPONSES],
  ["a known owner and none", [...owned("moonshot"), { id: MODEL }], RESPONSES],
  ["only another model", [{ id: "team/writer", owned_by: "moonshot" }], RESPONSES],
  ["only the same name in another case", [{ id: "Team/Coder", owned_by: "moonshot" }], RESPONSES],
  ["only a part of the name", [{ id: "coder", owned_by: "moonshot" }], RESPONSES],
  ["no models at all", [], RESPONSES],
])("routing by owner: %s", (_name, ownership, api) => {
  expect(protocols([MODEL], ownership)).toEqual({ [MODEL]: api });
});

test("without routing by owner every model uses Responses", () => {
  expect(protocols([MODEL, "moonshot/kimi-k2"])).toEqual({
    [MODEL]: RESPONSES,
    "moonshot/kimi-k2": RESPONSES,
  });
});

test("owners are matched by the complete ID, whatever the order of the two lists", () => {
  const ids = ["b/x", "constructor", "x", "a/x", "a/b/x"];
  const ownership = [
    { id: "a/b/x", owned_by: "moonshot" },
    { id: "x", owned_by: "openai" },
    { id: "not listed", owned_by: "moonshot" },
    { id: "a/x", owned_by: "openai" },
    { id: "b/x", owned_by: "moonshot" },
  ];
  expect(protocols(ids, ownership)).toEqual({
    "b/x": CHAT,
    constructor: RESPONSES,
    x: RESPONSES,
    "a/x": RESPONSES,
    "a/b/x": CHAT,
  });
});

const ENHANCED = "/v1/models?client_version=pi";
const OWNERSHIP = "/v1/models";

const ownership = (owners: Record<string, string>) =>
  Response.json({
    object: "list",
    data: Object.entries(owners).map(([id, owned_by]) => ({ id, object: "model", owned_by })),
  });

/** A stand-in for CLIProxyAPI with an answer for each of the two lists. */
function serveLists(answers: { enhanced(): Response; ownership(): Response | Promise<Response> }) {
  return serve((path) => (path.endsWith(ENHANCED) ? answers.enhanced() : answers.ownership()));
}

const working = () => ({
  enhanced: () => catalog("a", "b"),
  ownership: (): Response | Promise<Response> => ownership({ b: "moonshot", a: "openai" }),
});

const paths = (cpa: { requests: { path: string }[] }) => cpa.requests.map(({ path }) => path).sort();

/** Sign in the way the login does. Routing by owner was turned on before. */
function signIn(address: string, key = KEY, report?: (result: RefreshResult) => void) {
  if (!profile.read(CONFIG)) profile.write(CONFIG, { routeByModelFamily: true });
  const { storage, saved } = fakeStorage();
  const from = beginConnecting(storage);
  return { saved, done: connect({ from, address, key, storage, report }) };
}

const apis = () =>
  Object.fromEntries(
    Object.entries(profile.json(SNAPSHOT).rows).map(([id, row]) => [id, (row as { api: string }).api]),
  );

test("the first sign-in with routing by owner asks once for each list and routes by the answers", async () => {
  await using cpa = serveLists(working());
  const results: RefreshResult[] = [];
  await signIn(cpa.url, KEY, (result) => results.push(result)).done;
  expect(paths(cpa)).toEqual([OWNERSHIP, ENHANCED]);
  expect(cpa.requests.map(({ key }) => key)).toEqual([`Bearer ${KEY}`, `Bearer ${KEY}`]);

  const models = await discoverModels(KEY);
  expect(models.map(({ id, api }) => [id, api as string])).toEqual([
    ["a", RESPONSES],
    ["b", CHAT],
  ]);
  expect(profile.json(SNAPSHOT).mode).toBe("family");
  expect(apis()).toEqual({ a: RESPONSES, b: CHAT });
  expect(cpa.requests).toHaveLength(2);
  expect(results).toEqual([{ models: 2 }]);

  await Promise.all([discoverModels(KEY), discoverModels(KEY)]);
  expect(cpa.requests).toHaveLength(4);
});

test("both lists are requested at the same time, so that OMP does not give up waiting", async () => {
  const answers = working();
  const both = Promise.withResolvers<void>();
  let open = 0;
  const arrive = async (answer: () => Response | Promise<Response>) => {
    open += 1;
    if (open === 2) both.resolve();
    await both.promise;
    return answer();
  };
  await using cpa = serve((path) => arrive(path.endsWith(ENHANCED) ? answers.enhanced : answers.ownership));
  await signIn(cpa.url).done;
  expect(open).toBe(2);
});

test("an empty list of owners is a complete answer", async () => {
  await using cpa = serveLists({ ...working(), ownership: () => ownership({}) });
  await signIn(cpa.url).done;
  await discoverModels(KEY);
  expect(apis()).toEqual({ a: RESPONSES, b: RESPONSES });
});

const rejected = () => Response.json({ error: "Invalid API key" }, { status: 401 });
const failures: [string, () => Response, string][] = [
  ["HTTP 503", () => new Response("", { status: 503 }), "HTTP 503"],
  ["HTTP 403", () => new Response("", { status: 403 }), "HTTP 403"],
  ["a 401 of something in front of it", () => new Response("", { status: 401 }), "HTTP 401"],
  ["a page", () => new Response("<html>"), "not with a CLIProxyAPI model list"],
  ["a list of another kind", () => Response.json({ entries: [] }), "not with a CLIProxyAPI model list"],
  [
    "a redirect",
    () => new Response("", { status: 307, headers: { location: "/elsewhere" } }),
    "Redirects are not followed",
  ],
];
const ROUTING_HINT = "/cpa routing off";

for (const list of ["enhanced", "ownership"] as const) {
  test.each(failures)(`if the ${list} list answers with %s, nothing changes`, async (_name, fail, reason) => {
    const answers = working();
    await using cpa = serveLists({
      enhanced: () => answers.enhanced(),
      ownership: () => answers.ownership(),
    });
    await signIn(`${cpa.url}/old`).done;
    await discoverModels(KEY);
    const before = [profile.read(CONFIG), profile.read(SNAPSHOT)];

    answers[list] = fail;
    // Whatever the other list says now must not be used either.
    const other = list === "enhanced" ? "ownership" : "enhanced";
    answers[other] = other === "enhanced" ? () => catalog("new") : () => ownership({ a: "moonshot" });
    const refresh: Error = await discoverModels(KEY).then(Object, (error) => error);
    const { done, saved } = signIn(`${cpa.url}/new`, OTHER_KEY);
    const attempt: Error = await done.then(Object, (error) => error);
    for (const { message } of [refresh, attempt]) {
      expect(message).toContain(reason);
      // Only the list of owners can be done without.
      expect(message.includes(ROUTING_HINT)).toBe(list === "ownership");
    }
    expect(saved).toEqual([]);
    expect([profile.read(CONFIG), profile.read(SNAPSHOT)]).toEqual(before);
    expect(requireConnection(KEY).root).toBe(`${cpa.url}/old`);
  });

  test(`a key rejected for the ${list} list counts, even if the other one fails first`, async () => {
    const answers = working();
    const other = list === "enhanced" ? "ownership" : "enhanced";
    let failed: PromiseWithResolvers<void>;
    await using cpa = serve(async (path) => {
      const asked = path.endsWith(ENHANCED) ? "enhanced" : "ownership";
      if (answers[asked] === rejected) await failed.promise;
      return answers[asked]();
    });
    await signIn(cpa.url).done;
    await discoverModels(KEY);
    expect(profile.read(SNAPSHOT)).toBeDefined();

    failed = Promise.withResolvers<void>();
    answers[list] = rejected;
    answers[other] = () => {
      // Release the rejection on the next turn, after the competing error has been sent.
      setImmediate(failed.resolve);
      return new Response("", { status: 503 });
    };
    const { done, saved } = signIn(`${cpa.url}/new/v1`, OTHER_KEY);
    cpa.requests.length = 0;
    await expect(done).rejects.toThrow("rejected this API key");
    // The second address is not tried any more.
    expect(paths(cpa)).toEqual([`/new${OWNERSHIP}`, `/new${ENHANCED}`]);
    expect(saved).toEqual([]);
    expect(profile.read(SNAPSHOT)).toBeDefined();

    failed = Promise.withResolvers<void>();
    await expect(discoverModels(KEY)).rejects.toThrow("rejected this API key");
    expect(profile.read(SNAPSHOT)).toBeUndefined();
  });
}

test("a missing list of owners is reported before a wrong guess of the address", async () => {
  await using cpa = serve((path) =>
    path === `/team/v1${ENHANCED}` ? catalog("a") : new Response("", { status: 404 }),
  );
  const { done } = signIn(`${cpa.url}/team/v1`);
  await expect(done).rejects.toThrow(ROUTING_HINT);
  expect(paths(cpa)).toHaveLength(4);
});
