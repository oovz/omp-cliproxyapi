import { afterEach, expect, test } from "bun:test";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import {
  discoverAuthStorage,
  type ExtensionAPI,
  type ExtensionCommandContext,
} from "@oh-my-pi/pi-coding-agent";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { registerCommands } from "../../src/commands/index.ts";
import { requireConnection } from "../../src/connection/current.ts";
import { createBinding } from "../../src/profile/binding.ts";
import { updateConfig } from "../../src/profile/config.ts";
import { registerProvider } from "../../src/provider/index.ts";
import { CONFIG, catalog, KEY, OTHER_KEY, SNAPSHOT, serve, useEmptyProfile, useSession } from "./support.ts";

// `/cpa url <address>` and `/cpa key` with OMP's own credential store and model registry. Only the interface
// is a stand-in: it answers the questions and collects what the user is told.

type Login = Parameters<ExtensionCommandContext["modelRegistry"]["authStorage"]["credentials"]["set"]>[1];

const stack: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of stack.splice(0).toReversed()) await undo();
});
const profile = useEmptyProfile();
const session = useSession();

const KEEP = "Keep the current key";
const NEW = "Enter a new key";
const login = (key: string) => ({ type: "api_key", key, source: "login" }) as const;

/** A session whose saved connection is `root` with `KEY`. */
async function connected(root: string, saved: Login = login(KEY)) {
  const storage = await discoverAuthStorage();
  stack.push(() => storage.close());
  await storage.credentials.set("cliproxyapi", saved);
  profile.write(CONFIG, { baseUrl: root, binding: createBinding(root, KEY) });
  // For models.yml OMP would still have what another test file wrote there.
  const modelRegistry = new ModelRegistry(storage, profile.path("no-models.yml"));
  stack.push(() => {
    modelRegistry.dispose();
    closeModelCache();
  });
  registerProvider({
    registerProvider: (name: string, config: never) => modelRegistry.registerProvider(name, config, "test"),
  } as never);

  let handler = async (_input: string, _ctx: ExtensionCommandContext) => {};
  registerCommands({
    registerCommand: (_name: string, command: { handler: typeof handler }) => {
      handler = command.handler;
    },
  } as unknown as ExtensionAPI);

  /** Run `/cpa <input>`. Without an answer, a question is cancelled. */
  const run = async (input: string, { choice, key }: { choice?: string; key?: string } = {}) => {
    const asked: string[] = [];
    const told: string[] = [];
    const ui = {
      notify: (message: string) => told.push(message),
      select: async (title: string) => {
        asked.push(title);
        return choice;
      },
      input: async (title: string, _placeholder: undefined, options: { secret?: boolean }) => {
        asked.push(options.secret ? title : `visible: ${title}`);
        return key;
      },
    };
    await handler(input, { hasUI: true, ui, modelRegistry } as unknown as ExtensionCommandContext);
    for (const secret of [KEY, OTHER_KEY]) expect([...asked, ...told].join()).not.toContain(secret);
    return { asked, told, result: told.at(-1) ?? "" };
  };
  const logins = () => storage.credentials.list("cliproxyapi").map(({ credential }) => credential);
  /** Do something in the moment in which the next command has saved its change and OMP has no new list yet. */
  const afterSaving = (action: () => Promise<unknown>) => {
    const refresh = modelRegistry.refreshDiscoverableProviders.bind(modelRegistry);
    modelRegistry.refreshDiscoverableProviders = async (...args) => {
      modelRegistry.refreshDiscoverableProviders = refresh;
      await action();
      return refresh(...args);
    };
  };
  const api = (id: string) =>
    modelRegistry.getProviderModels("cliproxyapi").find((model) => model.id === id)?.api as
      | string
      | undefined;
  return { run, logins, storage, afterSaving, api };
}

const LIST = "/v1/models?client_version=pi";
const sent = (path: string, key: string) => ({ path, key: `Bearer ${key}` });

test.each([200, 404, 503])(
  "/cpa key asks only the current address, even if that ends with /v1: %d",
  async (status) => {
    await using cpa = serve(() => (status === 200 ? catalog("a") : new Response("", { status })));
    const root = `${cpa.url}/team/v1`;
    const { run, logins } = await connected(root);
    const before = profile.read(CONFIG);
    const { asked, result } = await run("key", { key: OTHER_KEY });
    expect(asked).toEqual([`API key for ${root}`]);
    expect(cpa.requests).toEqual([sent(`/team/v1${LIST}`, OTHER_KEY)]);
    if (status === 200) {
      expect(result).toBe(`Connected to ${root}. 1 model is available.`);
      expect(requireConnection(OTHER_KEY).root).toBe(root);
      expect(logins()).toEqual([login(OTHER_KEY)]);
    } else {
      expect(result).toContain(`HTTP ${status}`);
      expect(profile.read(CONFIG)).toBe(before);
      expect(logins()).toEqual([login(KEY)]);
    }
  },
);

test("the saved key reaches a new address only after the user chose to keep it", async () => {
  await using old = serve(() => catalog("a"));
  await using next = serve(() => catalog("a", "b"));
  const { run, logins } = await connected(old.url);
  const question = `Which API key should be sent to this address?\n${next.url}/v1`;
  const before = profile.read(CONFIG);

  for (const answers of [{}, { choice: NEW }]) {
    const { asked, result } = await run(`url ${next.url}/v1`, answers);
    expect(asked[0]).toBe(question);
    expect(result).toBe("Cancelled. Nothing was changed.");
  }
  expect((await run(`url ${next.url}/v1`, { choice: NEW, key: " " })).result).toContain("No API key");
  expect(next.requests).toEqual([]);
  expect(profile.read(CONFIG)).toBe(before);

  const { asked, result } = await run(`url ${next.url}/v1`, { choice: KEEP });
  expect(asked).toEqual([question]);
  // The first candidate answered, so the address is saved without /v1.
  expect(result).toBe(`Connected to ${next.url}. 2 models are available.`);
  expect(next.requests).toEqual([sent(LIST, KEY)]);
  expect(Object.keys(profile.json(SNAPSHOT).rows)).toEqual(["a", "b"]);
  expect(old.requests).toEqual([]);
  expect(logins()).toEqual([login(KEY)]);
});

test("a new key for a new address goes there alone, and the old one goes nowhere", async () => {
  await using old = serve(() => catalog("a"));
  await using next = serve(() => catalog("a"));
  const { run, logins } = await connected(old.url);
  await run(`url ${next.url}`, { choice: NEW, key: OTHER_KEY });
  expect(next.requests).toEqual([sent(LIST, OTHER_KEY)]);
  expect(old.requests).toEqual([]);
  expect(logins()).toEqual([login(OTHER_KEY)]);
  expect(() => requireConnection(KEY)).toThrow("not confirmed");
});

const VARIABLE = "ROTATION_TEST_VARIABLE";

test.each<[string, Login]>([
  ["there are two logins", [login(KEY), login("sk-unit-another-one")]],
  ["the login is not a key", { type: "oauth", access: KEY, refresh: "r", expires: Date.now() + 3_600_000 }],
  ["OMP would send the value of a variable", login(VARIABLE)],
])("no key can be kept if %s", async (_name, saved) => {
  process.env[VARIABLE] = KEY;
  stack.push(() => delete process.env[VARIABLE]);
  await using next = serve(() => catalog("a"));
  const { run, logins } = await connected("http://127.0.0.1:1", saved);
  const { asked, result } = await run(`url ${next.url}`, { choice: KEEP, key: OTHER_KEY });
  expect(asked).toEqual([`API key for ${next.url}`]);
  expect(result).toStartWith(`Connected to ${next.url}.`);
  expect(next.requests).toEqual([sent(LIST, OTHER_KEY)]);
  expect(logins()).toEqual([login(OTHER_KEY)]);
});

test("the current address and invalid input change nothing and ask nothing", async () => {
  await using cpa = serve(() => catalog("a"));
  const { run } = await connected(`${cpa.url}/v1`);
  const before = profile.read(CONFIG);
  for (const [input, reason] of [
    [`url ${cpa.url}/v1/`, "already set"],
    ["url 127.0.0.1", "Enter a full address"],
    [`url http://${KEY}@127.0.0.1`, "without a user name"],
    [`url ${cpa.url} extra`, "Usage: /cpa url"],
    [`key ${OTHER_KEY}`, "Usage: /cpa key"],
  ] as const) {
    const { asked, told } = await run(input, { choice: KEEP, key: OTHER_KEY });
    expect([input, asked, told]).toEqual([input, [], [expect.stringContaining(reason)]]);
  }
  expect(cpa.requests).toEqual([]);
  expect(profile.read(CONFIG)).toBe(before);
});

test("a change by another process during the check wins over a kept key", async () => {
  const other = createBinding("http://127.0.0.1:2", OTHER_KEY);
  await using next = serve(async () => {
    await updateConfig({ baseUrl: "http://127.0.0.1:2", binding: other });
    return catalog("a");
  });
  const { run } = await connected("http://127.0.0.1:1");
  const { result } = await run(`url ${next.url}`, { choice: KEEP });
  expect(result).toContain("changed while this one was being checked");
  expect(profile.json(CONFIG)).toMatchObject({ baseUrl: "http://127.0.0.1:2", binding: other });
});

test("a login replaced during verification cannot be kept for a new address", async () => {
  const { run, logins } = await connected("http://127.0.0.1:1");
  const before = profile.read(CONFIG);
  const elsewhere = await discoverAuthStorage();
  stack.push(() => elsewhere.close());
  await using next = serve(async () => {
    await elsewhere.credentials.set("cliproxyapi", login(OTHER_KEY));
    return catalog("a");
  });
  const { result } = await run(`url ${next.url}`, { choice: KEEP });
  expect(next.requests).toEqual([sent(LIST, KEY)]);
  expect(result).toContain("changed while this one was being checked");
  expect(profile.read(CONFIG)).toBe(before);
  expect(logins()).toEqual([login(OTHER_KEY)]);
});

test("a key that another process saved meanwhile is the one that is kept", async () => {
  await using next = serve(() => catalog("a"));
  const { run } = await connected("http://127.0.0.1:1");
  const elsewhere = await discoverAuthStorage();
  stack.push(() => elsewhere.close());
  await elsewhere.credentials.set("cliproxyapi", login(OTHER_KEY));
  const { result } = await run(`url ${next.url}`, { choice: KEEP });
  expect(next.requests).toEqual([sent(LIST, OTHER_KEY)]);
  expect(result).toStartWith(`Connected to ${next.url}.`);
});

// A change of the connection and `/cpa routing` at the same time, in the same process.

const OWNERS = "/v1/models";
const owned = () => Response.json({ data: [{ id: "a", owned_by: "moonshot" }] });
const answer = (path: string) => (path === OWNERS ? owned() : catalog("a"));

/** CLIProxyAPI that waits before it answers the first request that `matches`. */
function serveHeld(matches: (path: string, key: string | null) => boolean) {
  const asked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let isHeld = false;
  const cpa = serve(async (path, request) => {
    if (!isHeld && matches(path, request.headers.get("authorization"))) {
      isHeld = true;
      asked.resolve();
      await release.promise;
    }
    return answer(path);
  });
  return Object.assign(cpa, { asked: asked.promise, release: () => release.resolve() });
}

/** The settings, the saved list and what OMP offers all belong to `root` with `key` and to this routing. */
function expectInUse({ api }: { api(id: string): unknown }, root: string, key: string, isOn: boolean) {
  const connection = requireConnection(key);
  const protocol = isOn ? "openai-completions" : "openai-responses";
  expect(connection).toMatchObject({ root, mode: isOn ? "family" : "default" });
  expect(profile.json(SNAPSHOT)).toMatchObject({
    ...{ digest: connection.digest, mode: connection.mode },
    rows: { a: { api: protocol } },
  });
  expect(api("a")).toBe(protocol);
  // Every result was shown by the command it belongs to.
  expect(session.notices).toEqual([]);
}

test.each<["key" | "url", string]>([
  ["key", OTHER_KEY],
  ["url", KEY],
])("a change of the %s that is saved first stops a change of routing", async (name, key) => {
  await using old = serveHeld((path) => path === OWNERS);
  await using next = serve(answer);
  const host = await connected(old.url);
  await host.run("refresh");
  const root = name === "key" ? old.url : next.url;
  const on = host.run("routing on");
  await old.asked;
  const { told } = await host.run(name === "key" ? "key" : `url ${root}`, { choice: KEEP, key });
  expect(told).toEqual([`Checking ${root}...`, `Connected to ${root}. 1 model is available.`]);
  old.release();
  expect((await on).told).toEqual([
    expect.stringMatching(/^Routing by model owner was not changed\. The connection or its settings changed/),
  ]);
  expectInUse(host, root, key, false);
  // The list that confirmed the connection was not requested again.
  const confirmed =
    name === "key" ? old.requests.filter((request) => request.key?.includes(key)) : next.requests;
  expect(confirmed).toEqual([sent(LIST, key)]);
});

test("a change of routing that is saved first stops a change of the key", async () => {
  await using cpa = serveHeld((_path, key) => key === `Bearer ${OTHER_KEY}`);
  const host = await connected(cpa.url);
  await host.run("refresh");
  const change = host.run("key", { key: OTHER_KEY });
  await cpa.asked;
  expect((await host.run("routing on")).result).toStartWith("Routing by model owner: on");
  cpa.release();
  expect((await change).result).toContain("changed while this one was being checked");
  expect(host.logins()).toEqual([login(KEY)]);
  expectInUse(host, cpa.url, KEY, true);
});

test.each([
  ["routing on", "key"],
  ["key", "routing on"],
])("after /cpa %s was saved, /cpa %s builds on it and both succeed", async (first, second) => {
  await using cpa = serve(answer);
  const host = await connected(cpa.url);
  await host.run("refresh");
  const results: Record<string, string[]> = {};
  const run = async (input: string) => {
    results[input] = (await host.run(input, { key: OTHER_KEY })).told;
  };
  host.afterSaving(() => run(second));
  await run(first);
  expect(results).toEqual({
    key: [`Checking ${cpa.url}...`, `Connected to ${cpa.url}. 1 model is available.`],
    "routing on": [expect.stringMatching(/^Routing by model owner: on\n/)],
  });
  expect(host.logins()).toEqual([login(OTHER_KEY)]);
  expectInUse(host, cpa.url, OTHER_KEY, true);
});
