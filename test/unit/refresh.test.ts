import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { discoverAuthStorage, type ExtensionAPI, type ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { describeFailure, refreshModels, watchModels } from "../../src/catalog/main-session.ts";
import { beginConnecting, connect } from "../../src/connection/connect.ts";
import { updateConfig } from "../../src/profile/config.ts";
import { registerProvider } from "../../src/provider/index.ts";
import { trackSession } from "../../src/sessions.ts";
import { modelListStatus } from "../../src/status/model-list.ts";
import { CONFIG, KEY, SNAPSHOT, serve, useEmptyProfile } from "./support.ts";

// Refreshes through OMP's own model registry and credential store. Only the session around them is a stand-in.

type Model = NonNullable<ExtensionContext["model"]>;

const stack: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of stack.splice(0).toReversed()) await undo();
});
// After the lines above, so that nothing is open any more when the files are deleted.
const profile = useEmptyProfile();

const list = (models: Record<string, object>) =>
  Response.json({
    models: Object.entries(models).map(([slug, row]) => ({ slug, visibility: "list", ...row })),
  });
const REJECTED = () => Response.json({ error: "Invalid API key" }, { status: 401 });
const DOWN = () => new Response("", { status: 503 });
const LEVELS = (...efforts: string[]) => ({
  supported_reasoning_levels: efforts.map((effort) => ({ effort })),
});

/** CLIProxyAPI with one model `a`, a profile that is signed in to it, and OMP's registry with its list. */
async function connected() {
  const cpa = {
    answer: (): Response | Promise<Response> => list({ a: {} }),
    requests: 0,
  };
  const server = serve(() => {
    cpa.requests += 1;
    return cpa.answer();
  });
  stack.push(() => server[Symbol.asyncDispose]());
  const storage = await discoverAuthStorage();
  stack.push(() => storage.close());
  const from = beginConnecting(storage);
  await connect({ from, candidates: [server.url], key: KEY, storage });
  const modelRegistry = new ModelRegistry(storage, profile.path("models.yml"));
  stack.push(() => {
    modelRegistry.dispose();
    closeModelCache();
  });
  registerProvider({
    registerProvider: (name: string, config: never) => modelRegistry.registerProvider(name, config, "test"),
  } as never);
  expect(await refreshModels({ modelRegistry })).toEqual({ models: 1 });
  cpa.requests = 0;

  return {
    cpa,
    modelRegistry,
    offered: () => modelRegistry.getProviderModels("cliproxyapi").map(({ id }) => id),
    model: (id: string) => modelRegistry.getProviderModels("cliproxyapi").find((model) => model.id === id),
    /** What OMP does by itself, for example when the user opens the list of models. */
    refreshByOmp: async () => {
      await modelRegistry.refreshDiscoverableProviders(["cliproxyapi"], "online");
      await Bun.sleep(0);
    },
  };
}

/** One instance of the extension in a session of OMP. `adopt` is what OMP makes of a model it is given. */
function openSession(
  modelRegistry: ModelRegistry,
  { model, adopt = (next) => next }: { model?: Model; adopt?: (model: Model) => Model },
) {
  const handlers: [string, (event: object, ctx: object) => unknown][] = [];
  const session = {
    model: model && adopt(model),
    selected: [] as string[],
    notices: [] as string[],
    idle: true,
    level: undefined as string | undefined,
    emit: async (type: string, event: object = {}) => {
      for (const [name, handler] of handlers) if (name === type) await handler({ type, ...event }, ctx);
    },
  };
  const ctx = {
    agent: { kind: "main" },
    hasUI: true,
    ui: { notify: (message: string) => session.notices.push(message) },
    modelRegistry,
    isIdle: () => session.idle,
    get model() {
      return session.model;
    },
  };
  const pi = {
    on: (name: string, handler: (event: object, ctx: object) => unknown) => handlers.push([name, handler]),
    getThinkingLevel: () => session.level,
    setModel: async (next: Model) => {
      session.selected.push(next.id);
      session.model = adopt(next);
      // As OMP does it: the nearest level that the model has.
      const efforts = (next.thinking?.efforts ?? []) as string[];
      if (session.level && !efforts.includes(session.level)) session.level = efforts.at(-1);
      return true;
    },
  } as unknown as ExtensionAPI;
  trackSession(pi);
  watchModels(pi);
  stack.push(() => session.emit("session_shutdown"));
  return { ...session, session };
}

const REMAINS = "The previous model list stays in use.";
const STOPPED = "nothing is sent until a refresh succeeds";

test.each<[string, () => Response, string, string]>([
  ["503", DOWN, "HTTP 503", REMAINS],
  ["403", () => new Response("", { status: 403 }), "HTTP 403", REMAINS],
  ["401 of an upstream", () => Response.json({ error: { message: "no" } }, { status: 401 }), "401", REMAINS],
  ["a web page", () => new Response("<html>"), "not with a CLIProxyAPI model list", REMAINS],
  ["a rejected key", REJECTED, "rejected this API key", STOPPED],
])(
  "a refresh that ends with %s is never a success, although OMP lands its old list",
  async (_name, answer, reason, rest) => {
    const { cpa, modelRegistry, offered } = await connected();
    let landed = 0;
    modelRegistry.onCatalogLanded(() => {
      landed += 1;
    });
    cpa.answer = answer;
    const result = await refreshModels({ modelRegistry });
    expect(landed).toBe(1);
    expect(cpa.requests).toBe(1);
    const text = "error" in result ? describeFailure({ modelRegistry }, result.error) : "";
    expect(text).toContain(reason);
    expect(text).toContain(rest);
    expect(offered()).toEqual(["a"]);
    expect((await modelListStatus({ modelRegistry } as never)).join("\n")).toContain(`Last refresh: failed.`);

    cpa.answer = () => list({ a: {}, b: {} });
    expect(await refreshModels({ modelRegistry })).toEqual({ models: 2 });
    expect(offered()).toEqual(["a", "b"]);
    expect((await modelListStatus({ modelRegistry } as never)).join("\n")).not.toContain("Last refresh");
  },
);

test("an empty list is a success", async () => {
  const { cpa, modelRegistry, offered } = await connected();
  cpa.answer = () => list({ a: { visibility: "hide" } });
  expect(await refreshModels({ modelRegistry })).toEqual({ models: 0 });
  expect(offered()).toEqual([]);
  expect(profile.json(SNAPSHOT).rows).toEqual({});
});

test("a refresh is no success if OMP ends up with another list than the snapshot", async () => {
  const { cpa, modelRegistry } = await connected();
  cpa.answer = () => list({ a: {}, b: {} });
  modelRegistry.onCatalogLanded(() => {
    // Another process publishes for the same connection.
    const { rows, ...snapshot } = profile.json(SNAPSHOT);
    profile.write(SNAPSHOT, { ...snapshot, rows: { ...rows, c: rows.a } });
  });
  const result = await refreshModels({ modelRegistry });
  expect(modelRegistry.getProviderDiscoveryState("cliproxyapi")?.status).toBe("ok");
  expect(result).toEqual({
    error: expect.objectContaining({ message: expect.stringContaining("Run /cpa refresh again") }),
  });
});

test("a discarded refresh is a failure and leaves the list as it is", async () => {
  const { cpa, modelRegistry, offered } = await connected();
  cpa.answer = async () => {
    await updateConfig({ routeByModelFamily: true });
    return list({ late: {} });
  };
  const before = profile.read(SNAPSHOT);
  const result = await refreshModels({ modelRegistry });
  expect(result).toEqual({
    error: expect.objectContaining({ message: expect.stringContaining("discarded") }),
  });
  expect(offered()).toEqual(["a"]);
  expect(profile.read(SNAPSHOT)).toBe(before);
});

test("without a usable connection nothing is requested and OMP's list stays", async () => {
  const { cpa, modelRegistry, offered } = await connected();
  profile.write(CONFIG, { ...profile.json(CONFIG), baseUrl: "http://127.0.0.1:1" });
  await expect(refreshModels({ modelRegistry })).rejects.toThrow("not confirmed");
  await modelRegistry.authStorage.credentials.remove("cliproxyapi");
  await expect(refreshModels({ modelRegistry })).rejects.toThrow("not connected");
  expect(cpa.requests).toBe(0);
  expect(offered()).toEqual(["a"]);
});

test("a changed model is selected once, also after the session was replaced in the same process", async () => {
  const { cpa, modelRegistry, model, refreshByOmp } = await connected();
  const first = openSession(modelRegistry, { model: model("a") });
  await first.emit("session_start");
  await first.emit("session_shutdown");
  const second = openSession(modelRegistry, { model: model("a") });
  await second.emit("session_start");
  // OMP can announce the start of a session again.
  await second.emit("session_start");

  cpa.answer = () => list({ a: { context_window: 1000 } });
  await refreshByOmp();
  expect(second.selected).toEqual(["a"]);
  expect(second.session.model?.contextWindow).toBe(1000);
  expect(second.notices).toEqual(["CLIProxyAPI changed a. The change applies from the next message."]);
  expect(first.selected).toEqual([]);

  await second.emit("session_shutdown");
  cpa.answer = () => list({ a: { context_window: 2000 } });
  await refreshByOmp();
  expect(second.selected).toEqual(["a"]);
});

test("nothing is selected without a change, after a failure and for other providers", async () => {
  const { cpa, modelRegistry, model, refreshByOmp } = await connected();
  const session = openSession(modelRegistry, { model: model("a") });
  await session.emit("session_start");
  // New names and other models are no reason.
  cpa.answer = () => list({ a: { display_name: "New name" }, b: {} });
  await refreshByOmp();
  cpa.answer = DOWN;
  await refreshByOmp();
  session.session.model = { ...(model("a") as Model), provider: "other" };
  cpa.answer = () => list({ a: { context_window: 1000 } });
  await refreshByOmp();
  expect(session.selected).toEqual([]);
  expect(session.notices).toEqual([]);
});

test.each<[string, object]>([
  ["window", { context_window: 1000 }],
  ["output limit", { max_tokens: 1000 }],
  ["input types", { input_modalities: ["text", "image"] }],
  ["levels", LEVELS("low")],
  ["protocol details", { supports_reasoning_effort_updates: true }],
])("a change of the %s is taken over", async (_name, change) => {
  const { cpa, modelRegistry, model, refreshByOmp } = await connected();
  const session = openSession(modelRegistry, { model: model("a") });
  await session.emit("session_start");
  cpa.answer = () => list({ a: change });
  await refreshByOmp();
  await refreshByOmp();
  expect(session.selected).toEqual(["a"]);
});

test("values that OMP fits to the session cause neither repeated selections nor a notice", async () => {
  const { modelRegistry, model, refreshByOmp } = await connected();
  const adopt = (next: Model) => ({ ...next, contextWindow: 5 });
  const session = openSession(modelRegistry, { model: model("a"), adopt });
  await session.emit("session_start");
  await refreshByOmp();
  await refreshByOmp();
  expect(session.selected).toEqual(["a"]);
  expect(session.notices).toEqual([]);
});

test("a level that is gone is named together with the one that replaces it", async () => {
  const { cpa, modelRegistry, refreshByOmp, model } = await connected();
  cpa.answer = () => list({ a: LEVELS("low", "medium", "high") });
  await refreshByOmp();
  const session = openSession(modelRegistry, { model: model("a") });
  session.session.level = "high";
  await session.emit("session_start");
  cpa.answer = () => list({ a: LEVELS("low", "medium") });
  await refreshByOmp();
  expect(session.notices).toEqual([expect.stringContaining("changed from high to medium")]);
});

test("during a reply the change waits until OMP does not continue it any more", async () => {
  const { cpa, modelRegistry, model, refreshByOmp } = await connected();
  const session = openSession(modelRegistry, { model: model("a") });
  await session.emit("session_start");
  session.session.idle = false;
  await session.emit("agent_start");
  cpa.answer = () => list({ a: { context_window: 1000 } });
  expect(await refreshModels({ modelRegistry })).toEqual({ models: 1 });
  expect(session.selected).toEqual([]);

  // Between two parts of a reply OMP is idle.
  session.session.idle = true;
  await session.emit("agent_end", { willContinue: true });
  await refreshByOmp();
  expect(session.selected).toEqual([]);

  // The end of a reply can arrive when the next one is already running.
  session.session.idle = false;
  await session.emit("agent_end");
  expect(session.selected).toEqual([]);
  session.session.idle = true;
  await session.emit("agent_end");
  expect(session.selected).toEqual(["a"]);
});

test("a reply that ends because the user leaves the conversation does not block later changes", async () => {
  const { cpa, modelRegistry, model, refreshByOmp } = await connected();
  const session = openSession(modelRegistry, { model: model("a") });
  await session.emit("session_start");
  await session.emit("agent_start");
  await session.emit("session_switch", { reason: "new" });
  cpa.answer = () => list({ a: { context_window: 1000 } });
  await refreshByOmp();
  expect(session.selected).toEqual(["a"]);
});

test("a model that is gone is reported once, and again only after it came back", async () => {
  const { cpa, modelRegistry, model, refreshByOmp } = await connected();
  const session = openSession(modelRegistry, { model: model("a") });
  await session.emit("session_start");
  const gone = expect.stringContaining("no longer offers a,");
  cpa.answer = () => list({ b: {} });
  await refreshByOmp();
  await refreshByOmp();
  expect(session.notices).toEqual([gone]);
  cpa.answer = () => list({ a: {} });
  await refreshByOmp();
  cpa.answer = () => list({});
  await refreshByOmp();
  expect(session.notices).toEqual([gone, gone]);
  expect(session.selected).toEqual([]);
});

test.each([
  ["a new list", { a: {}, b: {} }, ["a", "b"]],
  ["an empty list", {}, []],
])("%s is not lost to an older one that OMP read before and shows later", async (_name, models, expected) => {
  const { cpa, modelRegistry, model, offered } = await connected();
  const session = openSession(modelRegistry, { model: model("a") });
  await session.emit("session_start");
  const slow = Promise.withResolvers<never[]>();
  const other = { baseUrl: "http://127.0.0.1:1/v1", api: "openai-responses", apiKey: "other-key" } as const;
  modelRegistry.registerProvider("slow", { ...other, fetchDynamicModels: () => slow.promise }, "test");
  const seen: string[][] = [];
  modelRegistry.onCatalogLanded(() => seen.push(offered()));
  // Reads the list of CLIProxyAPI from the cache and waits for the other provider, as after the start.
  const older = modelRegistry.refreshRuntimeProviders("online-if-uncached");
  await Bun.sleep(100);
  cpa.answer = () => list(models);
  await refreshModels({ modelRegistry });
  slow.resolve([]);
  await older;
  await Bun.sleep(100);
  // The older list did replace the new one.
  expect(seen.slice(-3)).toEqual([expected, ["a"], expected]);
  expect(offered()).toEqual(expected);
  expect(cpa.requests).toBe(1);
});

test("after signing out no model is reported as gone, although OMP's list is empty", async () => {
  const { modelRegistry, model, refreshByOmp, offered } = await connected();
  const session = openSession(modelRegistry, { model: model("a") });
  await session.emit("session_start");
  await modelRegistry.authStorage.credentials.remove("cliproxyapi");
  await refreshByOmp();
  expect(offered()).toEqual([]);
  expect(session.notices).toEqual([]);
});

test("a model that OMP merged with another one is not reported as gone", async () => {
  const { cpa, modelRegistry, model, refreshByOmp, offered } = await connected();
  const pair = ["team/kimi-k2", "team/kimi-k2-thinking"] as const;
  cpa.answer = () => list({ [pair[1]]: {} });
  await refreshByOmp();
  const alone = model(offered()[0] ?? "") as Model;
  const session = openSession(modelRegistry, { model: { ...alone, id: pair[1] } });
  await session.emit("session_start");
  cpa.answer = () => list({ [pair[0]]: {}, [pair[1]]: {} });
  await refreshByOmp();
  expect(offered()).toEqual([pair[0]]);
  expect(session.notices).toEqual([]);
});

test("a failure that OMP does not show is reported only if it stops everything", async () => {
  const { cpa, modelRegistry, model, refreshByOmp } = await connected();
  const session = openSession(modelRegistry, { model: model("a") });
  await session.emit("session_start");
  cpa.answer = DOWN;
  await refreshByOmp();
  expect(session.notices).toEqual([]);
  cpa.answer = REJECTED;
  await refreshByOmp();
  expect(session.notices).toEqual([expect.stringMatching(/rejected this API key[\s\S]*nothing is sent/)]);
  session.notices.length = 0;
  // Whoever asked for the refresh reports the failure.
  expect(await refreshModels({ modelRegistry })).toHaveProperty("error");
  expect(session.notices).toEqual([]);
});

test("a failed refresh at the start is reported with what is left", async () => {
  const { cpa, modelRegistry } = await connected();
  const start = async () => {
    const session = openSession(modelRegistry, {});
    await session.emit("session_start");
    await session.emit("session_shutdown");
    return session.notices;
  };
  cpa.answer = DOWN;
  expect(await start()).toEqual([]);
  expect(cpa.requests).toBe(0);

  const { rows, ...snapshot } = profile.json(SNAPSHOT);
  profile.write(SNAPSHOT, { ...snapshot, rows: { ...rows, b: rows.a } });
  expect(await start()).toEqual([expect.stringMatching(/HTTP 503[\s\S]*models can be missing or refused/)]);
  rmSync(profile.path(SNAPSHOT));
  expect(await start()).toEqual([expect.stringMatching(/HTTP 503[\s\S]*nothing is sent/)]);
});

test("a protocol in modelOverrides does not cause a refresh at every start", async () => {
  const { cpa, modelRegistry, model } = await connected();
  profile.write("models.yml", {
    providers: { cliproxyapi: { modelOverrides: { a: { api: "openai-completions" } } } },
  });
  await modelRegistry.refresh("offline");
  expect(model("a")?.api).toBe("openai-completions");
  const session = openSession(modelRegistry, { model: model("a") });
  await session.emit("session_start");
  expect(cpa.requests).toBe(0);
  expect([session.selected, session.notices]).toEqual([[], []]);
});
