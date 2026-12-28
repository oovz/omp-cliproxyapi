import { expect } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { type Bench, startBench } from "../bench/index.ts";
import { ENHANCED_CATALOG } from "../bench/proxy.ts";
import type { OmpProfile, TuiSession } from "../drivers/index.ts";
import { type Scenario, scenario } from "../runner/scenario.ts";
import { activeLogins, CONFIG, SNAPSHOT, signIn, wrapped } from "./support.ts";

const MODEL = ["--model", "cliproxyapi/acme/coder"];
const REJECTION = { status: 401, body: { error: "Invalid API key" } };
const KEEP = "Keep the current key";
const NEW = "Enter a new key";

/** A profile that is signed in at `main` with the first key, and the bench without records of that. */
async function connected(s: Scenario) {
  const bench = await s.use(startBench());
  const omp = await s.omp();
  await omp.writeAgentFile(CONFIG, JSON.stringify({ routeByModelFamily: false, future: { kept: true } }));
  await signIn(omp, bench);
  bench.reset();
  return { bench, omp, main: bench.proxy.url("main"), team: bench.proxy.url("team") };
}

const saved = async (omp: OmpProfile) => [
  await omp.readAgentFile(CONFIG),
  await omp.readAgentFile(SNAPSHOT),
  activeLogins(omp),
];

/** Which key arrived where, without repetitions. */
const destinations = (bench: Bench) => [
  ...new Set(bench.proxy.requests.map(({ port, keys }) => `${port}:${keys.authorization}`)),
];

let messages = 0;
/** Talk in the same session. The only request goes to `port` with `key`. */
async function converse(tui: TuiSession, bench: Bench, port: string, key: string) {
  bench.reset();
  const text = `Answer number ${++messages}`;
  bench.upstreams.codex.enqueue({ text });
  await tui.submit("Hello");
  await tui.waitFor(text);
  expect(bench.proxy.requests).toMatchObject([
    { method: "POST", port, path: expect.stringMatching(/\/v1\/responses$/), keys: { authorization: key } },
  ]);
  bench.reset();
}

/** Answer the question for a key. Its field hides what is typed. */
async function enterKey(tui: TuiSession, address: string, key: string) {
  await tui.waitFor(wrapped(`API key for ${address}`));
  await tui.typeSecret(key);
  tui.press("enter");
  await tui.waitUntilGone("API key for");
}

/** Wait for the question whether to keep the key, which has to show the whole address. */
async function askedToKeep(tui: TuiSession, address: string) {
  await tui.waitFor(KEEP);
  expect(tui.screen()).toMatch(wrapped(address));
  expect(tui.screen()).toContain(NEW);
}

scenario("C4", async (s) => {
  const { bench, omp, main } = await connected(s);
  const { primary, secondary, rejected } = bench.keys;
  const before = await saved(omp);
  await using tui = await omp.tui({ args: MODEL });
  await converse(tui, bench, "main", "primary");

  await tui.submit("/cpa key");
  await enterKey(tui, main, rejected);
  await tui.waitFor("rejected this API key");
  expect(bench.proxy.requests).toMatchObject([
    { method: "GET", port: "main", keys: { authorization: "rejected" }, client: { status: 401 } },
  ]);
  expect(await saved(omp)).toEqual(before);
  await converse(tui, bench, "main", "primary");

  await tui.submit("/cpa key");
  await tui.waitFor("API key for");
  await tui.typeSecret(secondary);
  tui.press("escape");
  await tui.waitFor("Cancelled. Nothing was changed.");
  expect(bench.proxy.requests).toEqual([]);
  expect(await saved(omp)).toEqual(before);
  await converse(tui, bench, "main", "primary");

  await tui.submit("/cpa key");
  await enterKey(tui, main, secondary);
  await tui.waitFor(`Connected to ${main}. 2 models are available.`);
  // The list that confirmed the key is also the new model list.
  expect(bench.proxy.requests).toMatchObject([
    {
      ...{ method: "GET", port: "main", path: expect.stringMatching(ENHANCED_CATALOG) },
      keys: { authorization: "secondary" },
    },
  ]);
  expect(activeLogins(omp)).toMatchObject([{ key: secondary }]);
  const settings = JSON.parse((await omp.readAgentFile(CONFIG)) ?? "");
  expect(settings).toMatchObject({ baseUrl: main, routeByModelFamily: false, future: { kept: true } });
  await converse(tui, bench, "main", "secondary");

  for (const key of [primary, secondary, rejected]) expect(tui.everShown(key)).toBe(false);
  for (const path of await omp.filesContaining(secondary)) {
    expect(path).toMatch(/^home\/\.omp\/agent\/agent\.db/);
  }
  expect(await omp.filesContaining(rejected)).toEqual([]);
});

scenario("C5", "failures and cancelling keep the connection, success replaces it", async (s) => {
  const { bench, omp, main, team } = await connected(s);
  const { primary, secondary } = bench.keys;
  const before = await saved(omp);
  await using tui = await omp.tui({ args: MODEL });
  await converse(tui, bench, "main", "primary");

  // The same address
  await tui.submit(`/cpa url ${main}/`);
  await tui.waitFor("This address is already set.");
  expect(bench.proxy.requests).toEqual([]);

  // Cancelled at either question
  await tui.submit(`/cpa url ${team}`);
  await askedToKeep(tui, team);
  // Nothing goes out before the answer.
  await Bun.sleep(1_000);
  expect(bench.proxy.requests).toEqual([]);
  tui.press("escape");
  await tui.waitUntilGone(KEEP);
  await tui.submit(`/cpa url ${team}`);
  await askedToKeep(tui, team);
  // Enter alone does not send the saved key.
  tui.press("enter");
  await tui.waitFor(wrapped(`API key for ${team}`));
  tui.press("escape");
  await tui.waitUntilGone("API key for");
  expect(bench.proxy.requests).toEqual([]);
  expect(await saved(omp)).toEqual(before);
  await converse(tui, bench, "main", "primary");

  const keep = async (address: string) => {
    await tui.submit(`/cpa url ${address}`);
    await askedToKeep(tui, address);
    tui.press("down", "enter");
    await tui.waitUntilGone(KEEP);
  };

  // The key is rejected there, or nobody answers
  const rejecting = bench.proxy.inject({ port: "team", respond: REJECTION });
  await keep(team);
  await tui.waitFor("rejected this API key");
  expect(rejecting.fired).toBe(1);
  expect(await saved(omp)).toEqual(before);
  await converse(tui, bench, "main", "primary");
  await keep("http://127.0.0.1:9");
  await tui.waitFor("Cannot reach http://127.0.0.1:9");
  expect(await saved(omp)).toEqual(before);
  await converse(tui, bench, "main", "primary");

  // Kept. `/v1` belongs to this address, which only shows when the address without it is not found.
  await keep(team);
  await tui.waitFor(`Connected to ${team}. 2 models are available.`);
  expect(
    bench.proxy.requests.map(({ port, keys, client }) => [port, keys.authorization, client.status]),
  ).toEqual([
    ["team", "primary", 404],
    ["team", "primary", 200],
  ]);
  const settings = JSON.parse((await omp.readAgentFile(CONFIG)) ?? "");
  expect(settings).toMatchObject({ baseUrl: team, routeByModelFamily: false, future: { kept: true } });
  expect(activeLogins(omp)).toEqual(before[2] as never);
  await converse(tui, bench, "team", "primary");

  // Another key for another address
  await tui.submit(`/cpa url ${main}`);
  await askedToKeep(tui, main);
  tui.press("enter");
  await enterKey(tui, main, secondary);
  await tui.waitFor(`Connected to ${main}. 2 models are available.`);
  expect(destinations(bench)).toEqual(["main:secondary"]);
  expect(activeLogins(omp)).toMatchObject([{ key: secondary }]);
  await converse(tui, bench, "main", "secondary");
  for (const key of [primary, secondary]) expect(tui.everShown(key)).toBe(false);
});

scenario("C5", "the connection is saved but the model list is not", async (s) => {
  const { bench, omp, team } = await connected(s);
  await using tui = await omp.tui({ args: MODEL });
  await converse(tui, bench, "main", "primary");
  // A directory of this name cannot be replaced by a file.
  await rm(join(omp.agentDir, SNAPSHOT));
  await omp.writeAgentFile(`${SNAPSHOT}/file`, "");
  await tui.submit(`/cpa url ${team}`);
  await tui.waitFor(KEEP);
  tui.press("down", "enter");
  await tui.waitFor(wrapped(`Connected to ${team}, but the model list was not updated. Run /cpa refresh.`));
  await tui.submit("/cpa refresh");
  await tui.waitFor("The model list could not be refreshed.");

  await rm(join(omp.agentDir, SNAPSHOT), { recursive: true });
  await tui.submit("/cpa refresh");
  await tui.waitFor("The model list is up to date. 2 models are available.");
  await converse(tui, bench, "team", "primary");
});
