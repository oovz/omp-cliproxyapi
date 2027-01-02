import { expect, test } from "bun:test";
import { classify as classifyError, retriable } from "@oh-my-pi/pi-ai/error";
import { discoverModels, prepareRefresh, type RefreshResult } from "../../src/catalog/refresh.ts";
import { beginConnecting, connect } from "../../src/connection/connect.ts";
import { requireConnection } from "../../src/connection/current.ts";
import { createBinding } from "../../src/profile/binding.ts";
import { updateConfig } from "../../src/profile/config.ts";
import { connectionText } from "../../src/text/connection.ts";
import { requestText } from "../../src/text/request.ts";
import { CONFIG, catalog, fakeStorage, KEY, OTHER_KEY, SNAPSHOT, serve, useEmptyProfile } from "./support.ts";

const profile = useEmptyProfile();

/** Sign in to `root` the way the login does, without the questions. */
async function signIn(address: string, key = KEY, { storage = fakeStorage().storage } = {}) {
  return connect({ from: beginConnecting(storage), address, key, storage });
}

const rejected = () => Response.json({ error: "Invalid API key" }, { status: 401 });

test("a confirmed address and key are saved together, and only then the key counts", async () => {
  await using cpa = serve(() => catalog("a"));
  const { storage, saved } = fakeStorage();
  expect(() => requireConnection(KEY)).toThrow("not confirmed");
  await signIn(cpa.url, KEY, { storage });
  expect(saved).toEqual([{ provider: "cliproxyapi", type: "api_key", key: KEY, source: "login" }]);
  expect(cpa.requests).toEqual([{ path: "/v1/models?client_version=pi", key: `Bearer ${KEY}` }]);
  expect(requireConnection(KEY)).toMatchObject({ root: cpa.url, mode: "default" });
  expect(() => requireConnection(OTHER_KEY)).toThrow("not confirmed");
  expect(() => requireConnection(undefined)).toThrow("not connected");
});

test("editing the address by hand stops the use of the key", async () => {
  await using cpa = serve(() => catalog("a"));
  await signIn(cpa.url);
  profile.write(CONFIG, { ...profile.json(CONFIG), baseUrl: "http://127.0.0.1:1" });
  expect(() => requireConnection(KEY)).toThrow("not confirmed");
});

test("the second candidate is used if the first one is wrong", async () => {
  await using cpa = serve((path) =>
    path.startsWith("/team/v1/v1/") ? catalog("a") : new Response("", { status: 404 }),
  );
  const { connection } = await signIn(`${cpa.url}/team/v1`);
  expect(connection.root).toBe(`${cpa.url}/team/v1`);
});

test("a rejected key is not tried at the second candidate", async () => {
  await using cpa = serve(rejected);
  await expect(signIn(`${cpa.url}/v1`)).rejects.toThrow("rejected this API key");
  expect(cpa.requests).toHaveLength(1);
});

test("if both candidates fail, a real answer is reported before a wrong path", async () => {
  await using cpa = serve(
    (path) => new Response("", { status: path.startsWith("/team/v1/v1/") ? 500 : 404 }),
  );
  await expect(signIn(`${cpa.url}/team/v1`)).rejects.toThrow("HTTP 500");
});

test("if OMP cannot save the key, the previous settings come back", async () => {
  await using cpa = serve(() => catalog("a"));
  await signIn(cpa.url);
  const before = profile.read(CONFIG);
  const { storage } = fakeStorage({ failure: new Error("database is locked") });
  await expect(signIn(`${cpa.url}/other`, OTHER_KEY, { storage })).rejects.toThrow("database is locked");
  expect(profile.read(CONFIG)).toBe(before);
  expect(requireConnection(KEY).root).toBe(cpa.url);
});

test("cancelling while the address is being checked saves nothing", async () => {
  const cancelled = new AbortController();
  await using cpa = serve(() => {
    cancelled.abort(new Error("cancelled by the user"));
    return catalog("a");
  });
  const { storage, saved } = fakeStorage();
  const from = beginConnecting(storage);
  const attempt = connect({ from, address: cpa.url, key: KEY, storage, signal: cancelled.signal });
  await expect(attempt).rejects.toThrow("cancelled by the user");
  expect(cpa.requests).toHaveLength(1);
  expect(saved).toEqual([]);
  expect(profile.read(CONFIG)).toBeUndefined();
});

test.each([
  { baseUrl: "http://elsewhere" },
  { routeByModelFamily: true },
  { binding: createBinding("http://elsewhere", OTHER_KEY) },
])("a change by someone else during the check wins: %j", async (change) => {
  await using cpa = serve(async () => {
    await updateConfig(change);
    return catalog("a");
  });
  const { storage, saved } = fakeStorage();
  await expect(signIn(cpa.url, KEY, { storage })).rejects.toThrow("Try again");
  expect(saved).toEqual([]);
  expect(profile.json(CONFIG)).toMatchObject({ baseUrl: "http://127.0.0.1:8317", ...change });
});

test("nothing starts with --api-key, a provider of the same name or damaged settings", () => {
  const { storage } = fakeStorage();
  expect(() => beginConnecting(fakeStorage({ runtimeKey: true }).storage)).toThrow("--api-key");
  profile.write("models.yml", "providers: { cliproxyapi: { baseUrl: http://host } }");
  expect(() => beginConnecting(storage)).toThrow("models.yml");
  profile.write("models.yml", "");
  profile.write(CONFIG, "{");
  expect(() => beginConnecting(storage)).toThrow("damaged");
});

test("the first refresh after a sign-in publishes the catalog that confirmed it, without a request", async () => {
  await using cpa = serve(() => catalog("a", "b"));
  const { connection, catalogs } = await signIn(cpa.url);
  const results: RefreshResult[] = [];
  prepareRefresh(connection, catalogs, (result) => results.push(result));

  expect((await discoverModels(KEY)).map(({ id }) => id)).toEqual(["a", "b"]);
  expect(cpa.requests).toHaveLength(1);
  expect(results).toEqual([{ models: 2 }]);
  const row = { api: "openai-responses", websockets: false, grammarTools: false };
  expect(profile.json(SNAPSHOT)).toEqual({
    digest: profile.json(CONFIG).binding.digest,
    mode: "default",
    fetchedAt: catalogs.fetchedAt,
    rows: { a: row, b: row },
  });
  expect(profile.read(SNAPSHOT)).not.toContain(KEY);

  await discoverModels(KEY);
  expect(cpa.requests).toHaveLength(2);
  expect(results).toHaveLength(1);
});

test("refreshes at the same time share one request, also between instances of the extension", async () => {
  await using cpa = serve(async () => {
    await Bun.sleep(50);
    return catalog("a");
  });
  await signIn(cpa.url);
  // OMP can import the files of the extension again under another name.
  const path = "../../src/catalog/refresh.ts?second-instance";
  const second: typeof import("../../src/catalog/refresh.ts") = await import(path);
  expect(second.discoverModels).not.toBe(discoverModels);
  const lists = await Promise.all([discoverModels(KEY), second.discoverModels(KEY), discoverModels(KEY)]);
  expect(lists.map((list) => list.length)).toEqual([1, 1, 1]);
  expect(cpa.requests).toHaveLength(2);
});

test("no key means no models, and an unconfirmed key an error, both without a request", async () => {
  await using cpa = serve(() => catalog("a"));
  await signIn(cpa.url);
  expect(await discoverModels(undefined)).toEqual([]);
  await expect(discoverModels(OTHER_KEY)).rejects.toThrow("not confirmed");
  expect(cpa.requests).toHaveLength(1);
});

test("a failed refresh keeps the snapshot, a rejected key deletes it", async () => {
  let answer = () => catalog("a");
  await using cpa = serve(() => answer());
  await signIn(cpa.url);
  await discoverModels(KEY);
  const before = profile.read(SNAPSHOT);

  const failures: [() => Response, string][] = [
    [() => new Response("", { status: 503 }), "HTTP 503"],
    [() => Response.json({ error: { message: "upstream" } }, { status: 401 }), "HTTP 401"],
    [() => new Response("<html>"), "not with a CLIProxyAPI model list"],
    [() => Response.json({ data: [] }), "7.1.3 or later"],
    [() => new Response("", { status: 307, headers: { location: "/elsewhere" } }), "HTTP 307"],
  ];
  for (const [reply, message] of failures) {
    answer = reply;
    await expect(discoverModels(KEY)).rejects.toThrow(message);
    expect(profile.read(SNAPSHOT)).toBe(before);
  }
  expect(cpa.requests.filter(({ path }) => path.includes("elsewhere"))).toEqual([]);

  answer = rejected;
  await expect(discoverModels(KEY)).rejects.toThrow("rejected this API key");
  expect(profile.read(SNAPSHOT)).toBeUndefined();
});

test("a late answer for an old connection changes nothing and never returns its own models", async () => {
  const release = Promise.withResolvers<void>();
  const asked = Promise.withResolvers<void>();
  let hold = false;
  await using old = serve(async () => {
    if (hold) {
      asked.resolve();
      await release.promise;
    }
    return catalog("old");
  });
  await using current = serve(() => catalog("current"));
  await signIn(old.url);
  hold = true;
  const late = discoverModels(KEY);
  await asked.promise;

  await signIn(current.url, OTHER_KEY);
  await discoverModels(OTHER_KEY);
  const published = profile.read(SNAPSHOT);
  release.resolve();
  expect((await late).map(({ id }) => id)).toEqual(["current"]);
  expect(profile.read(SNAPSHOT)).toBe(published);
});

test("a list of another process with the same time is not taken for the own one", async () => {
  const asked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let hold = false;
  await using old = serve(async () => {
    if (hold) {
      asked.resolve();
      await release.promise;
    }
    return catalog("old");
  });
  await using current = serve(() => catalog("own"));
  await signIn(old.url);
  hold = true;
  const late = discoverModels(KEY);
  await asked.promise;

  await signIn(current.url, OTHER_KEY);
  await discoverModels(OTHER_KEY);
  const { rows, ...own } = profile.json(SNAPSHOT);
  profile.write(SNAPSHOT, { ...own, rows: { foreign: rows.own } });
  release.resolve();
  await expect(late).rejects.toThrow("discarded");
});

test("an address edit alone invalidates pending refreshes, including rejections", async () => {
  let answer = () => catalog("old");
  await using cpa = serve(() => answer());
  await signIn(cpa.url);
  await discoverModels(KEY);
  const confirmed = profile.json(CONFIG);
  const saved = profile.read(SNAPSHOT);
  for (const result of [() => catalog("new"), rejected]) {
    profile.write(CONFIG, confirmed);
    answer = () => {
      profile.write(CONFIG, { ...confirmed, baseUrl: `${cpa.url}/other` });
      return result();
    };
    await expect(discoverModels(KEY)).rejects.toThrow("discarded");
    expect(profile.read(SNAPSHOT)).toBe(saved);
  }
});

test("a late answer is an error if this process has published nothing newer", async () => {
  let refreshing = false;
  await using cpa = serve(async () => {
    if (refreshing) await updateConfig({ routeByModelFamily: true });
    return catalog("a");
  });
  await signIn(cpa.url);
  refreshing = true;
  await expect(discoverModels(KEY)).rejects.toThrow("discarded");
  expect(profile.read(SNAPSHOT)).toBeUndefined();
});

test("OMP does not repeat a request because of the wording of a refusal", () => {
  const { notConnected, unconfirmed, runtimeKey, savedKeyVariable } = connectionText;
  const { changedDuringRequest, otherAddress } = connectionText;
  const refusals = [
    notConnected,
    unconfirmed,
    runtimeKey,
    savedKeyVariable,
    changedDuringRequest,
    otherAddress,
  ];
  for (const text of [...refusals, ...Object.values(requestText)]) {
    expect([text, retriable(classifyError(new Error(text)))]).toEqual([text, false]);
  }
  // The same check does recognize a text that OMP repeats.
  expect(retriable(classifyError(new Error("HTTP 503")))).toBe(true);
});
