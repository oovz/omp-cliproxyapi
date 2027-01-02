import { expect } from "bun:test";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { type FileLockHandle, tryAcquireFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { type Bench, type Channel, startBench } from "../bench/index.ts";
import { ENHANCED_CATALOG, type Injection, OWNERSHIP_CATALOG } from "../bench/proxy.ts";
import { candidate, installArguments } from "../drivers/candidate.ts";
import type { OmpProfile, RpcSession } from "../drivers/index.ts";
import { type Scenario, scenario } from "../runner/scenario.ts";
import { CONFIG, command, notices, ompLogin, SNAPSHOT, signIn, wrapped } from "./support.ts";

/** Belongs to moonshot, so it uses Chat Completions while routing by owner is on. */
const MODEL = "acme/writer";
const SELECT = { args: ["--model", `cliproxyapi/${MODEL}`] };
const RESPONSES = "/v1/responses";
const CHAT = "/v1/chat/completions";
const OWNERS = "/v1/models";
const ENHANCED = "/v1/models?client_version=pi";
/** Time for anything OMP or the extension might still send. */
const SETTLE_MS = 2_000;

const ON = [
  "Routing by model owner: on",
  "Using OpenAI Responses: 1 model",
  "Using OpenAI Chat Completions: 1 model",
];
const OFF = ["Routing by model owner: off", "Using OpenAI Responses: 2 models"];
const USAGE = "Usage: /cpa routing [on|off]";

/** Run `/cpa routing ...` and expect the state it shows, apart from the line about the model list. */
async function routing(rpc: RpcSession, argument: string, state: string[]) {
  const shown = (await command(rpc, `/cpa routing ${argument}`)).at(-1) ?? "";
  const lines = shown.split("\n");
  expect(lines.filter((line) => !line.startsWith("Model list: "))).toEqual(state);
  return lines;
}

const paths = (bench: Bench) => bench.proxy.requests.map(({ path }) => path).sort();

/** Send a message and expect it at `path`, and nothing else. */
async function talk(bench: Bench, rpc: RpcSession, path: string, id = MODEL) {
  bench.proxy.requests.length = 0;
  if (id !== MODEL) await rpc.request({ type: "set_model", provider: "cliproxyapi", modelId: id });
  expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
  expect(bench.proxy.requests).toMatchObject([{ method: "POST", path, body: { model: id } }]);
  bench.proxy.requests.length = 0;
}

interface Offered {
  provider: string;
  id: string;
  api: string;
}

async function offered(rpc: RpcSession) {
  const { models } = await rpc.request<{ models: Offered[] }>({ type: "get_available_models" });
  const names = (own: boolean) =>
    models
      .filter(({ provider }) => (provider === "cliproxyapi") === own)
      .map(({ provider, id, api }) => `${provider}/${id} ${api}`)
      .sort();
  return { own: names(true), others: names(false) };
}

const files = async (omp: OmpProfile) => [await omp.readAgentFile(CONFIG), await omp.readAgentFile(SNAPSHOT)];

const written = async (omp: OmpProfile) =>
  Promise.all([CONFIG, SNAPSHOT].map(async (name) => (await stat(join(omp.agentDir, name))).mtimeMs));

const setting = async (omp: OmpProfile) =>
  JSON.parse((await omp.readAgentFile(CONFIG)) ?? "{}").routeByModelFamily;

const mode = async (omp: OmpProfile) => JSON.parse((await omp.readAgentFile(SNAPSHOT)) ?? "{}").mode;

async function connected(s: Scenario) {
  const bench = await s.use(startBench());
  const omp = await s.omp();
  await omp.addOtherModel();
  await signIn(omp, bench);
  bench.reset();
  return { bench, omp };
}

scenario("R3", "on and off, each with a restart, and nothing to do the second time", async (s) => {
  const { bench, omp } = await connected(s);
  const others: string[][] = [];
  const steps = [
    ["on", ON, CHAT, [OWNERS, ENHANCED]],
    ["off", OFF, RESPONSES, [ENHANCED]],
  ] as const;
  for (const [argument, state, path, lists] of steps) {
    {
      await using rpc = await omp.rpc(SELECT);
      // Showing the state asks for nothing.
      await routing(rpc, "", argument === "on" ? OFF : ON);
      others.push((await offered(rpc)).others);
      expect(paths(bench)).toEqual([]);

      const shown = await routing(rpc, argument, [...state]);
      expect(paths(bench)).toEqual([...lists]);
      others.push((await offered(rpc)).others);
      await talk(bench, rpc, path);

      const before = [await files(omp), await written(omp)];
      expect(await routing(rpc, argument, [...state])).toEqual(shown);
      expect(await routing(rpc, "", [...state])).toEqual(shown);
      expect([await files(omp), await written(omp)]).toEqual(before);
      // The status says the same.
      const [status = ""] = await command(rpc, "/cpa status");
      for (const line of shown.slice(0, 2)) expect(status.split("\n")).toContain(line);
      expect(paths(bench)).toEqual([]);
    }
    await using restarted = await omp.rpc(SELECT);
    await routing(restarted, "", [...state]);
    await Bun.sleep(SETTLE_MS);
    expect(paths(bench)).toEqual([]);
    await talk(bench, restarted, path);
  }
  expect(others[0]).toContain("other/model openai-completions");
  for (const list of others) expect(list).toEqual(others[0] ?? []);
});

scenario("R3", "returning to a model does not lose a second protocol change", async (s) => {
  const { bench, omp } = await connected(s);
  await using rpc = await omp.rpc(SELECT);
  await routing(rpc, "on", ON);
  await talk(bench, rpc, CHAT);
  await rpc.request({ type: "set_model", provider: "cliproxyapi", modelId: "acme/coder" });
  await routing(rpc, "off", OFF);
  await rpc.request({ type: "set_model", provider: "cliproxyapi", modelId: MODEL });
  await talk(bench, rpc, RESPONSES);
  await routing(rpc, "on", ON);
  await talk(bench, rpc, CHAT);
});

scenario("R3", "input that is not on or off only shows the usage", async (s) => {
  const { bench, omp } = await connected(s);
  await using rpc = await omp.rpc(SELECT);
  const before = await files(omp);
  for (const argument of ["maybe", "ON", "on off", "on on", "off now", "true", bench.keys.primary])
    expect(await command(rpc, `/cpa routing ${argument}`)).toEqual([USAGE]);
  expect(await files(omp)).toEqual(before);
  expect(paths(bench)).toEqual([]);
});

scenario("R3", "without a connection the setting is saved for the next sign-in", async (s) => {
  const bench = await s.use(startBench());
  const omp = await s.omp();
  const other = { args: ["--model", await omp.addOtherModel()] };
  {
    await using rpc = await omp.rpc(other);
    const later = expect.stringMatching(/^The setting is saved and applies as soon as/);
    await routing(rpc, "on", ["Routing by model owner: on", later]);
    const saved = await files(omp);
    expect(saved).toEqual([expect.stringContaining('"routeByModelFamily": true'), undefined]);
    await routing(rpc, "on", ["Routing by model owner: on", later]);
    expect(await files(omp)).toEqual(saved);
    await routing(rpc, "off", ["Routing by model owner: off", later]);
    expect(await setting(omp)).toBe(false);
    await routing(rpc, "on", ["Routing by model owner: on", later]);
  }
  expect(paths(bench)).toEqual([]);
  await signIn(omp, bench);
  expect(paths(bench)).toEqual([OWNERS, ENHANCED]);
  await using rpc = await omp.rpc(SELECT);
  await routing(rpc, "", ON);
  await talk(bench, rpc, CHAT);
});

/** What other processes of the profile use to take turns with its files. */
const tryLock = (omp: OmpProfile) => tryAcquireFileLock(join(omp.agentDir, CONFIG));

async function lock(omp: OmpProfile): Promise<FileLockHandle> {
  while (true) {
    const held = tryLock(omp);
    if (held) return held;
    await Bun.sleep(5);
  }
}

scenario("R3", "if the setting cannot be saved, everything stays as it was", async (s) => {
  const { bench, omp } = await connected(s);
  await using rpc = await omp.rpc(SELECT);
  const before = [await files(omp), await offered(rpc)];
  const held = await lock(omp);
  try {
    expect(await command(rpc, "/cpa routing on")).toEqual([
      expect.stringMatching(/^Routing by model owner was not changed\. .*lock/),
    ]);
  } finally {
    held.release();
  }
  // It had already fetched everything.
  expect(paths(bench)).toEqual([OWNERS, ENHANCED]);
  expect([await files(omp), await offered(rpc)]).toEqual(before);
  await talk(bench, rpc, RESPONSES);
  await routing(rpc, "on", ON);
  await talk(bench, rpc, CHAT);
});

/**
 * Turn routing on and stop the extension after it saved the setting and before it can save the model list. Both
 * need the lock, and the extension has to take it twice, so it is caught in between sooner or later.
 */
async function catchInBetween(omp: OmpProfile, rpc: RpcSession) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const shown = command(rpc, "/cpa routing on");
    // The session can be stopped before it answers.
    shown.catch(() => {});
    while (true) {
      const held = tryLock(omp);
      if (held && (await setting(omp)) === true) {
        if ((await mode(omp)) === "default") return { held, shown };
        held.release();
        break;
      }
      held?.release();
      await new Promise(setImmediate);
    }
    await shown;
    await routing(rpc, "off", OFF);
  }
  throw new Error("The extension was always faster");
}

scenario("R3", "if the model list cannot be saved, the setting goes back", async (s) => {
  const { bench, omp } = await connected(s);
  await using rpc = await omp.rpc(SELECT);
  const { held, shown } = await catchInBetween(omp, rpc);
  const [, list] = await files(omp);
  const { own } = await offered(rpc);
  expect(own).toEqual(["cliproxyapi/acme/coder openai-responses", `cliproxyapi/${MODEL} openai-responses`]);
  // The extension waits 3 seconds for the lock, gives up, and then waits again to put the setting back.
  await Bun.sleep(4_500);
  expect(await setting(omp)).toBe(true);
  held.release();
  expect((await shown).at(-1)).toMatch(
    /^Routing by model owner was not changed\. The model list could not be refreshed\. .*lock.*\nThe previous model list stays in use\.$/,
  );
  expect([await setting(omp), (await files(omp))[1]]).toEqual([false, list]);
  expect((await offered(rpc)).own).toEqual(own);
  await routing(rpc, "", OFF);
  await talk(bench, rpc, RESPONSES);
});

scenario("R3", "if OMP is stopped in between, the next start follows the new setting", async (s) => {
  const { bench, omp } = await connected(s);
  {
    await using rpc = await omp.rpc(SELECT);
    const { held } = await catchInBetween(omp, rpc);
    await rpc[Symbol.asyncDispose]();
    held.release();
  }
  expect([await setting(omp), await mode(omp)]).toEqual([true, "default"]);
  bench.reset();

  // While the refresh at the start fails, the old list still works.
  {
    using _failing = bench.proxy.inject({ path: OWNERSHIP_CATALOG, respond: { status: 503 } });
    await using rpc = await omp.rpc(SELECT);
    await rpc.waitFor(({ message }) => String(message).includes("HTTP 503"));
    const [status = ""] = await command(rpc, "/cpa status");
    const shown = await routing(rpc, "", [
      "Routing by model owner: on",
      expect.stringMatching(/^Last refresh: failed\./) as unknown as string,
      "Using OpenAI Responses: 2 models",
    ]);
    const hint = shown.find((line) => line.startsWith("Model list: ")) ?? "";
    expect(hint).toEndWith("It was made for the other routing setting. Run /cpa refresh");
    expect(status.split("\n")).toContain(hint);
    await talk(bench, rpc, RESPONSES);
  }
  // The first message already follows the new setting.
  await using rpc = await omp.rpc(SELECT);
  expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
  expect(paths(bench)).toEqual([CHAT, OWNERS, ENHANCED]);
  expect(await mode(omp)).toBe("family");
  await routing(rpc, "", ON);
});

scenario("R3", "another profile keeps its own setting", async (s) => {
  const { bench, omp } = await connected(s);
  const env = { OMP_PROFILE: "second" };
  const directory = "../profiles/second/agent";
  await omp.writeAgentFile(`${directory}/config.yml`, (await omp.readAgentFile("config.yml")) ?? "");
  const installed = await omp.run(installArguments(candidate()), { env, timeout: 60_000 });
  expect(installed.exitCode).toBe(0);
  expect((await ompLogin(omp, bench.proxy.url("main"), bench.keys.primary, env)).exitCode).toBe(0);
  const second = async () => [
    await omp.readAgentFile(`${directory}/${CONFIG}`),
    await omp.readAgentFile(`${directory}/${SNAPSHOT}`),
  ];
  const before = await second();
  expect(before).toEqual([expect.stringContaining('"routeByModelFamily": false'), expect.any(String)]);

  await using other = await omp.rpc({ ...SELECT, env });
  await using rpc = await omp.rpc(SELECT);
  await routing(rpc, "on", ON);
  await talk(bench, rpc, CHAT);
  await routing(other, "", OFF);
  await talk(bench, other, RESPONSES);
  expect(await second()).toEqual(before);
});

const FAILURES: [string, Pick<Injection, "respond" | "delay">, string][] = [
  ["no answer", { delay: new Promise<void>(() => {}) }, "did not answer within 10 seconds"],
  ["403", { respond: { status: 403, body: { error: "forbidden" } } }, "HTTP 403"],
  ["503", { respond: { status: 503, body: { error: { message: "overloaded" } } } }, "HTTP 503"],
  ["a web page", { respond: { body: "<html>Sign in</html>" } }, "not with a CLIProxyAPI model list"],
];

for (const [argument, lists, before, after] of [
  ["on", { enhanced: ENHANCED_CATALOG, owners: OWNERSHIP_CATALOG }, [OFF, RESPONSES], [ON, CHAT]],
  ["off", { enhanced: ENHANCED_CATALOG }, [ON, CHAT], [OFF, RESPONSES]],
] as const) {
  scenario("R4", `turning it ${argument} fails as a whole and works again later`, async (s) => {
    const { bench, omp } = await connected(s);
    await using rpc = await omp.rpc(SELECT);
    if (argument === "off") await routing(rpc, "on", ON);
    const saved = [await files(omp), await offered(rpc)];
    for (const [list, path] of Object.entries(lists)) {
      for (const [name, failure, reason] of FAILURES) {
        const active = bench.proxy.inject({ path, ...failure });
        const started = Date.now();
        const shown = await command(rpc, `/cpa routing ${argument}`);
        expect([list, name, shown]).toEqual([list, name, [expect.stringContaining(reason)]]);
        expect(shown[0]).toStartWith("Routing by model owner was not changed.");
        expect(shown[0]).toEndWith("The previous model list stays in use.");
        // OMP itself gives up after 15 seconds.
        expect(Date.now() - started).toBeLessThan(15_000);
        expect(active.fired).toBe(1);
        active[Symbol.dispose]();
        expect([await files(omp), await offered(rpc)]).toEqual(saved);
        await talk(bench, rpc, before[1]);
      }
    }
    await routing(rpc, "", [...before[0]]);
    await routing(rpc, argument, [...after[0]]);
    await talk(bench, rpc, after[1]);
  });
}

scenario("R4", "a rejected key keeps the setting and stops everything", async (s) => {
  const { bench, omp } = await connected(s);
  await using rpc = await omp.rpc(SELECT);
  await talk(bench, rpc, RESPONSES);
  const [config] = await files(omp);
  const rejected = bench.proxy.inject({
    path: OWNERSHIP_CATALOG,
    respond: { status: 401, body: { error: "Invalid API key" } },
  });
  expect(await command(rpc, "/cpa routing on")).toEqual([
    expect.stringMatching(
      /^Routing by model owner was not changed\. .*rejected this API key.*\nThere is no model list now, so nothing is sent/,
    ),
  ]);
  expect(rejected.fired).toBe(1);
  expect(await files(omp)).toEqual([config, undefined]);
  bench.proxy.requests.length = 0;
  expect(await rpc.prompt("Hello")).toMatchObject({
    status: "error",
    error: expect.stringContaining("Run /cpa key"),
  });
  expect(paths(bench)).toEqual([]);
});

scenario("R6", async (s) => {
  const [a, b, c] = ["team/a", "team/b", "team/c"] as const;
  const model = (alias: string) => ({ name: `upstream-${alias}`, alias });
  const channels: Channel[] = [
    { kind: "chat", name: "moonshot", models: [model(a), model(c)] },
    { kind: "codex", models: [{ name: "gpt-5.5", alias: b }] },
  ];
  const bench = await s.use(startBench({ channels }));
  const omp = await s.omp();
  const only = (...ids: string[]) =>
    bench.proxy.inject({
      path: ENHANCED_CATALOG,
      rewrite: ({ models, ...rest }) => ({
        ...rest,
        models: models.filter(({ slug }: { slug: string }) => ids.includes(slug)),
      }),
    });
  const old = only(a, b);
  await signIn(omp, bench);
  const select = { args: ["--model", `cliproxyapi/${b}`] };
  const kept = [`cliproxyapi/${a} openai-completions`, `cliproxyapi/${b} openai-responses`];
  const expectKept = async (rpc: RpcSession) => {
    bench.proxy.requests.length = 0;
    expect(await command(rpc, "/cpa refresh")).toEqual([
      expect.stringMatching(
        /^The model list could not be refreshed\..*HTTP 503.*\nThe previous model list stays/,
      ),
    ]);
    // The new list of models did arrive.
    expect(paths(bench)).toEqual([OWNERS, ENHANCED]);
    expect((await offered(rpc)).own).toEqual(kept);
    expect((await command(rpc, "/cpa status"))[0]).toMatch(/\nLast refresh: failed\. .*HTTP 503/);
    await talk(bench, rpc, CHAT, a);
    await talk(bench, rpc, RESPONSES, b);
  };

  {
    await using rpc = await omp.rpc(select);
    await routing(rpc, "on", ON);
    expect((await offered(rpc)).own).toEqual(kept);
    old[Symbol.dispose]();
    only(b, c);
    bench.proxy.inject({ path: OWNERSHIP_CATALOG, times: 2, respond: { status: 503 } });
    await expectKept(rpc);
  }
  await using rpc = await omp.rpc(select);
  await expectKept(rpc);

  expect((await command(rpc, "/cpa refresh")).at(-1)).toBe(
    "The model list is up to date. 2 models are available.",
  );
  expect((await offered(rpc)).own).toEqual([
    `cliproxyapi/${b} openai-responses`,
    `cliproxyapi/${c} openai-completions`,
  ]);
  await talk(bench, rpc, CHAT, c);
  await talk(bench, rpc, RESPONSES, b);
});

scenario("R7", "a refresh across two changes cannot restore a removed model", async (s) => {
  const { bench, omp } = await connected(s);
  await using rpc = await omp.rpc(SELECT);
  await talk(bench, rpc, RESPONSES);
  const release = Promise.withResolvers<void>();
  const old = bench.proxy.inject({ path: ENHANCED_CATALOG, times: 1, delay: release.promise });
  const changed = bench.proxy.inject({
    path: ENHANCED_CATALOG,
    rewrite: ({ models }) => ({ models: models.filter(({ slug }: { slug: string }) => slug !== MODEL) }),
  });
  const late = command(rpc, "/cpa refresh");
  while (!old.fired) await Bun.sleep(20);
  await routing(rpc, "on", ["Routing by model owner: on", "Using OpenAI Responses: 1 model"]);
  const off = command(rpc, "/cpa routing off");
  while (await setting(omp)) await Bun.sleep(20);
  release.resolve();
  await Promise.all([late, off]);
  expect([old.fired, changed.fired]).toEqual([1, 2]);
  expect(paths(bench)).toEqual([OWNERS, ENHANCED, ENHANCED, ENHANCED]);
  const turn = await rpc.prompt("Again");
  expect(paths(bench)).toEqual([OWNERS, ENHANCED, ENHANCED, ENHANCED]);
  expect(turn.error).toContain("does not contain this model");
  expect((await offered(rpc)).own).toEqual(["cliproxyapi/acme/coder openai-responses"]);
  expect(await mode(omp)).toBe("default");
});

const REJECTION = { status: 401, body: { error: "Invalid API key" } };

scenario("D3", "a locked profile cannot hide a rejection or leave inference enabled", async (s) => {
  const { bench, omp } = await connected(s);
  await using rpc = await omp.rpc(SELECT);
  await talk(bench, rpc, RESPONSES);
  const before = await files(omp);
  const held = await lock(omp);
  const rejected = bench.proxy.inject({ path: ENHANCED_CATALOG, respond: REJECTION, times: 1 });
  let shown: string[];
  try {
    shown = await command(rpc, "/cpa refresh");
  } finally {
    held.release();
  }
  expect(rejected.fired).toBe(1);
  expect(await files(omp)).toEqual(before);
  const turn = await rpc.prompt("Again");
  expect(paths(bench)).toEqual([ENHANCED]);
  expect(turn.error).toContain("Run /cpa key");
  expect(shown).toEqual([expect.stringMatching(/rejected this API key.*\/cpa key\.\n.*nothing is sent/)]);
  expect((await command(rpc, "/cpa status")).join()).toContain("rejected this API key");
  await command(rpc, "/cpa refresh");
  await talk(bench, rpc, RESPONSES);
});

scenario("R7", "a rejection ends the wait for owners even when another command follows", async (s) => {
  const { bench, omp } = await connected(s);
  await using rpc = await omp.rpc(SELECT);
  await talk(bench, rpc, RESPONSES);
  const release = Promise.withResolvers<void>();
  const held = bench.proxy.inject({ path: OWNERSHIP_CATALOG, delay: release.promise });
  const reject = Promise.withResolvers<void>();
  const rejected = bench.proxy.inject({
    path: ENHANCED_CATALOG,
    respond: REJECTION,
    times: 1,
    delay: reject.promise,
  });
  // Off needs to fetch again once the rejected list is gone. Do not revalidate the key yet.
  const down = bench.proxy.inject({ path: ENHANCED_CATALOG, respond: { status: 503 } });
  const on = command(rpc, "/cpa routing on");
  while (!held.fired || !rejected.fired) await Bun.sleep(20);
  reject.resolve();
  while (!bench.proxy.requests.some(({ client }) => client.status === 401)) await Bun.sleep(20);
  await command(rpc, "/cpa status");
  await command(rpc, "/cpa status");
  await command(rpc, "/cpa routing off");
  await on;
  expect(notices(rpc.frames).join()).toContain("rejected this API key");
  expect((await files(omp))[1]).toBeUndefined();
  expect([held.fired, rejected.fired, down.fired]).toEqual([1, 1, 1]);
  release.resolve();
  const turn = await rpc.prompt("Again");
  expect(turn.error).toContain("Run /cpa key");
  expect(paths(bench)).toEqual([OWNERS, ENHANCED, ENHANCED]);
});

scenario("R7", "off while on is still waiting for an answer", async (s) => {
  const { bench, omp } = await connected(s);
  await using rpc = await omp.rpc(SELECT);
  const before = [await files(omp), await offered(rpc)];
  const release = Promise.withResolvers<void>();
  const held = bench.proxy.inject({ path: OWNERSHIP_CATALOG, delay: release.promise });
  const on = command(rpc, "/cpa routing on");
  while (held.fired === 0) await Bun.sleep(20);
  await command(rpc, "/cpa routing off");
  release.resolve();
  await on;
  await Bun.sleep(SETTLE_MS);
  const told = notices(rpc.frames);
  expect(told).toContainEqual(expect.stringContaining("because a newer /cpa routing command replaced it."));
  expect(told).toContainEqual(expect.stringMatching(/^Routing by model owner: off\n/));
  expect(told).toHaveLength(2);
  expect([await files(omp), await offered(rpc)]).toEqual(before);
  expect(paths(bench)).toEqual([OWNERS, ENHANCED]);
  await talk(bench, rpc, RESPONSES);
});

scenario("R7", "with routing on, a new service without a list of owners is not taken", async (s) => {
  const { bench, omp } = await connected(s);
  await using tui = await omp.tui(SELECT);
  await tui.submit("/cpa routing on");
  await tui.waitFor("Using OpenAI Chat Completions: 1 model");
  const before = await files(omp);
  const failing = bench.proxy.inject({ port: "team", path: OWNERSHIP_CATALOG, respond: { status: 503 } });
  bench.proxy.requests.length = 0;
  await tui.submit("/login cliproxyapi");
  await tui.answer("CLIProxyAPI address", bench.proxy.url("team"));
  await tui.waitFor(/API key for[\s\S]*to submit/);
  await tui.typeSecret(bench.keys.secondary);
  tui.press("enter");
  await tui.waitFor(wrapped("Routing by model owner is on, but the list of owners is not available."));
  await tui.waitFor(wrapped("run /cpa routing off, then try again."));
  expect(failing.fired).toBe(1);
  // Two lists for each of the two ways to read an address that ends with /v1.
  expect(bench.proxy.requests.map(({ port }) => port)).toEqual(["team", "team", "team", "team"]);
  expect(await files(omp)).toEqual(before);

  bench.proxy.requests.length = 0;
  await tui.submit("Hello");
  await tui.waitFor("OK");
  expect(bench.proxy.requests).toMatchObject([
    { port: "main", path: CHAT, keys: { authorization: "primary" } },
  ]);
});
