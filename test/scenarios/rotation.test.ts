import { expect } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { type Bench, startBench } from "../bench/index.ts";
import { ENHANCED_CATALOG, OWNERSHIP_CATALOG } from "../bench/proxy.ts";
import type { OmpProfile, TuiSession } from "../drivers/index.ts";
import { type Scenario, scenario } from "../runner/scenario.ts";
import {
  activeLogins,
  CONFIG,
  command,
  KEEP,
  KEY_QUESTION,
  moveToTeam,
  NEW,
  notices,
  SNAPSHOT,
  signIn,
  WHICH_KEY,
  wrapped,
} from "./support.ts";

const MODEL = ["--model", "cliproxyapi/acme/coder"];
const REJECTION = { status: 401, body: { error: "Invalid API key" } };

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
  await askedForKey(tui, address);
  await tui.typeSecret(key);
  tui.press("enter");
  await tui.waitUntilGone(KEY_QUESTION);
}

/** Wait for the question whether to keep the key, which has to show the whole address. */
async function askedToKeep(tui: TuiSession, address: string) {
  await tui.waitFor(KEEP);
  const [, question = ""] = tui.screen().split("Which API key should be sent to this address?");
  // Without the frame around the lines.
  expect(question.replace(/[\s─╮│]/g, "")).toStartWith(address);
  expect(question).toContain(NEW);
}

const askedForKey = (tui: TuiSession, address: string) => tui.waitFor(`API key for ${address}`);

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
  await askedForKey(tui, main);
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

scenario("C4", "a rejected replacement key does not wait for the second list", async (s) => {
  const { bench, omp } = await connected(s);
  await using rpc = await omp.rpc({ args: MODEL });
  await command(rpc, "/cpa routing on");
  const before = await saved(omp);
  bench.reset();
  const release = Promise.withResolvers<void>();
  const held = bench.proxy.inject({ path: OWNERSHIP_CATALOG, delay: release.promise });
  const reject = Promise.withResolvers<void>();
  const denied = bench.proxy.inject({ path: ENHANCED_CATALOG, respond: REJECTION, delay: reject.promise });
  rpc.onDialog(KEY_QUESTION, { value: bench.keys.secondary });
  const change = rpc.prompt("/cpa key", { timeout: 5_000 });
  while (!held.fired || !denied.fired) await Bun.sleep(20);
  reject.resolve();
  expect(notices((await change).frames).at(-1)).toContain("rejected this API key");
  expect(destinations(bench)).toEqual(["main:secondary"]);
  release.resolve();
  expect(await saved(omp)).toEqual(before);
  expect((await rpc.prompt("Hello")).status).toBe("completed");
  expect(bench.proxy.requests.at(-1)).toMatchObject({ method: "POST", keys: { authorization: "primary" } });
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
  await askedForKey(tui, team);
  tui.press("escape");
  await tui.waitUntilGone(KEY_QUESTION);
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

scenario("C5", "the question about the saved key shows the whole address, however long it is", async (s) => {
  const { bench, omp } = await connected(s);
  await using tui = await omp.tui({ args: MODEL, cols: 70 });
  // OMP reads some titles as Markdown, where a pair of these characters disappears.
  const address = `http://127.0.0.1:9/${"a_long_*mount*_".repeat(9)}end`;
  tui.type(`/cpa url ${address}`);
  await tui.waitFor(/_end/);
  tui.press("enter");
  await askedToKeep(tui, address);
  tui.press("escape");
  await tui.waitFor("Cancelled. Nothing was changed.");
  expect(bench.proxy.requests).toEqual([]);
});

/** Which questions a command asked, and whether the answer was hidden. */
const questions = (frames: { [field: string]: unknown }[]) =>
  frames
    .filter(({ method }) => method === "select" || method === "input")
    .map(({ method, title, secret }) => [method, title, secret === true]);

scenario("C5", "without a saved key only a new one is asked for", async (s) => {
  const bench = await s.use(startBench());
  const omp = await s.omp();
  const args = ["--model", await omp.addOtherModel()];
  const root = bench.proxy.url("main");
  await using rpc = await omp.rpc({ args });
  rpc.onDialog(KEY_QUESTION, { value: bench.keys.primary });
  const { frames } = await rpc.prompt(`/cpa url ${root}`);
  expect(questions(frames)).toEqual([["input", `API key for ${root}`, true]]);
  expect(notices(frames)).toEqual([`Checking ${root}...`, `Connected to ${root}. 2 models are available.`]);
  expect(destinations(bench)).toEqual(["main:primary"]);
});

scenario("C5", "a service without the current model stops it until another one is chosen", async (s) => {
  const { bench, omp, team } = await connected(s);
  await using rpc = await omp.rpc({ args: MODEL });
  bench.proxy.inject({
    ...{ port: "team", path: ENHANCED_CATALOG },
    rewrite: ({ models }) => ({
      models: models.filter(({ slug }: { slug: string }) => slug !== "acme/coder"),
    }),
  });
  rpc.onDialog(WHICH_KEY, { value: KEEP });
  expect((await command(rpc, `/cpa url ${team}`)).sort()).toEqual([
    expect.stringMatching(/^CLIProxyAPI no longer offers acme\/coder.*\/model\.$/),
    `Checking ${team}...`,
    `Connected to ${team}. 1 model is available.`,
  ]);
  expect(await rpc.prompt("Hello")).toMatchObject({ status: "error" });
  expect(bench.proxy.requests.filter(({ method }) => method === "POST")).toEqual([]);

  await rpc.request({ type: "set_model", provider: "cliproxyapi", modelId: "acme/writer" });
  expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
  expect(destinations(bench)).toEqual(["team:primary"]);
});

scenario("C5", "a provider of the same name that was added to models.yml meanwhile", async (s) => {
  const { bench, omp, team } = await connected(s);
  await using rpc = await omp.rpc({ args: MODEL });
  const before = await saved(omp);
  const cliproxyapi = { baseUrl: "http://127.0.0.1:9/v1", apiKey: "sk-something" };
  await omp.writeAgentFile("models.yml", JSON.stringify({ providers: { cliproxyapi } }));
  for (const change of [`/cpa url ${team}`, "/cpa key"]) {
    const { frames } = await rpc.prompt(change);
    expect(questions(frames)).toEqual([]);
    expect(notices(frames)).toEqual([expect.stringMatching(/models\.yml already defines a provider/)]);
  }
  expect(await saved(omp)).toEqual(before);
  expect(bench.proxy.requests).toEqual([]);
});

for (const during of ["input", "verification"]) {
  scenario("C5", `a provider conflict during ${during} stops a new key`, async (s) => {
    const { bench, omp, main, team } = await connected(s);
    const before = await saved(omp);
    await using tui = await omp.tui({ args: MODEL });
    await converse(tui, bench, "main", "primary");
    await tui.submit("/cpa key");
    await askedForKey(tui, main);
    const release = Promise.withResolvers<void>();
    const held = bench.proxy.inject({ path: ENHANCED_CATALOG, delay: release.promise });
    if (during === "verification") {
      await enterKey(tui, main, bench.keys.secondary);
      while (!held.fired) await Bun.sleep(20);
    }
    const cliproxyapi = { baseUrl: team, api: "openai-responses", models: [{ id: "other" }] };
    await omp.writeAgentFile("models.yml", JSON.stringify({ providers: { cliproxyapi } }));
    release.resolve();
    if (during === "input") await enterKey(tui, main, bench.keys.secondary);
    await tui.waitFor(wrapped("already defines a provider"));
    expect(destinations(bench)).toEqual(during === "input" ? [] : ["main:secondary"]);
    expect(held.fired).toBe(during === "input" ? 0 : 1);
    expect(await saved(omp)).toEqual(before);
    await rm(join(omp.agentDir, "models.yml"));
    await converse(tui, bench, "main", "primary");
  });
}

scenario("C5", "routing by model owner stays on and decides about the new service", async (s) => {
  const bench = await s.use(startBench());
  const omp = await s.omp();
  await omp.writeAgentFile(CONFIG, JSON.stringify({ routeByModelFamily: true }));
  await signIn(omp, bench);
  bench.reset();
  const team = bench.proxy.url("team");
  await using rpc = await omp.rpc({ args: ["--model", "cliproxyapi/acme/writer"] });
  const before = await saved(omp);

  // Both lists are needed, so without the owners the service is not used.
  const failing = bench.proxy.inject({ port: "team", path: OWNERSHIP_CATALOG, respond: { status: 503 } });
  rpc.onDialog(WHICH_KEY, { value: KEEP });
  expect((await command(rpc, `/cpa url ${team}`)).at(-1)).toContain("/cpa routing off");
  expect(failing.fired).toBe(1);
  expect(await saved(omp)).toEqual(before);
  bench.reset();

  rpc.onDialog(WHICH_KEY, { value: KEEP });
  expect((await command(rpc, `/cpa url ${team}`)).at(-1)).toStartWith(`Connected to ${team}.`);
  expect(JSON.parse((await omp.readAgentFile(CONFIG)) ?? "")).toMatchObject({ routeByModelFamily: true });
  bench.reset();
  expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
  expect(bench.proxy.requests).toMatchObject([
    { method: "POST", port: "team", path: "/team/v1/v1/chat/completions" },
  ]);
});

/** Two running OMP processes of one profile. */
async function twoProcesses(s: Scenario, bench: Bench, omp: OmpProfile) {
  const start = () => s.use(omp.rpc({ args: MODEL }));
  const [first, second] = [await start(), await start()];
  for (const rpc of [first, second]) {
    expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
  }
  expect(destinations(bench)).toEqual(["main:primary"]);
  bench.reset();
  return [first, second] as const;
}

const FAMILY = { routeByModelFamily: true };

scenario("C6", "a late rejection describes neither the new key nor the new list", async (s) => {
  const { bench, omp, team } = await connected(s);
  const [first, second] = await twoProcesses(s, bench, omp);
  const release = Promise.withResolvers<void>();
  const held = bench.proxy.inject({ port: "main", delay: release.promise, respond: REJECTION });
  const late = [first, second].map((rpc) => command(rpc, "/cpa refresh"));
  while (held.fired < 2) await Bun.sleep(20);
  expect((await moveToTeam(first, bench)).at(-1)).toStartWith(`Connected to ${team}.`);
  const after = await saved(omp);
  release.resolve();
  const [local, other] = await Promise.all(late);
  expect(held.fired).toBe(2);
  expect(local?.at(-1)).toContain("up to date");
  expect(other?.at(-1)).toContain("discarded");
  expect(notices(first.frames).concat(notices(second.frames)).join()).not.toContain("rejected");
  expect(await saved(omp)).toEqual(after);
  for (const rpc of [first, second]) expect((await rpc.prompt("Hello")).status).toBe("completed");
  const posts = bench.proxy.requests.filter(({ method }) => method === "POST");
  expect(posts).toMatchObject([1, 2].map(() => ({ port: "team", keys: { authorization: "secondary" } })));
});

scenario("C6", "replies that are running end where they began", async (s) => {
  const { bench, omp, team } = await connected(s);
  const [first, second] = await twoProcesses(s, bench, omp);
  const release = Promise.withResolvers<void>();
  const reply = { text: "A long answer", stall: { after: "first-text", until: release.promise } } as const;
  bench.upstreams.codex.enqueue(reply, reply);
  const replies = [first.prompt("Hello"), second.prompt("Hello")];
  while (bench.upstreams.codex.requests.filter(({ faults }) => faults.length > 0).length < 2) {
    await Bun.sleep(20);
  }

  expect((await moveToTeam(first, bench)).at(-1)).toBe(`Connected to ${team}. 2 models are available.`);
  release.resolve();
  for (const running of replies) {
    expect(await running).toMatchObject({ status: "completed", text: "A long answer" });
  }
  const posts = () => bench.proxy.requests.filter(({ method }) => method === "POST");
  expect(posts()).toMatchObject([
    { port: "main", keys: { authorization: "primary" }, client: { outcome: "complete" } },
    { port: "main", keys: { authorization: "primary" }, client: { outcome: "complete" } },
  ]);

  // The next request of either process uses the new connection.
  for (const rpc of [second, first]) {
    bench.proxy.requests.length = 0;
    expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
    expect(destinations(bench)).toEqual(["team:secondary"]);
    expect(posts()).toHaveLength(1);
  }
});

scenario("C6", "a reply that calls a tool goes on with the new connection", async (s) => {
  const { bench, omp } = await connected(s);
  const [first, second] = await twoProcesses(s, bench, omp);
  const release = Promise.withResolvers<void>();
  const read = { name: "read", arguments: { path: "missing.txt" } };
  const reply = { tools: [read], stall: { after: "tools" as const, until: release.promise } };
  bench.upstreams.codex.enqueue(reply, reply);
  const replies = [first.prompt("Hello"), second.prompt("Hello")];
  while (bench.upstreams.codex.requests.filter(({ faults }) => faults.length > 0).length < 2) {
    await Bun.sleep(20);
  }
  await moveToTeam(first, bench);
  release.resolve();
  for (const running of replies) expect(await running).toMatchObject({ status: "completed", text: "OK" });
  const posts = bench.proxy.requests.filter(({ method }) => method === "POST");
  expect(posts.map(({ port, keys }) => `${port}:${keys.authorization}`)).toEqual([
    ...["main:primary", "main:primary"],
    ...["team:secondary", "team:secondary"],
  ]);
});

scenario("C6", "a refresh that ends after the change does not bring the old list back", async (s) => {
  const { bench, omp, team } = await connected(s);
  await omp.writeAgentFile(
    CONFIG,
    JSON.stringify({ ...JSON.parse((await omp.readAgentFile(CONFIG)) ?? ""), ...FAMILY }),
  );
  const [first, second] = await twoProcesses(s, bench, omp);
  // The new service has no acme/writer, and acme/coder has another protocol there.
  bench.proxy.inject({
    ...{ port: "team", path: ENHANCED_CATALOG },
    rewrite: ({ models }) => ({
      models: [
        ...models.filter(({ slug }: { slug: string }) => slug !== "acme/writer"),
        { ...models[0], slug: "acme/new" },
      ],
    }),
  });
  bench.proxy.inject({
    ...{ port: "team", path: OWNERSHIP_CATALOG },
    rewrite: () => ({ data: [{ id: "acme/coder", owned_by: "moonshot" }] }),
  });
  const release = Promise.withResolvers<void>();
  const held = bench.proxy.inject({ port: "main", method: "GET", delay: release.promise });
  const late = [first.prompt("/cpa refresh"), second.prompt("/cpa refresh")];
  // Two lists for each process.
  while (held.fired < 4) await Bun.sleep(20);

  expect((await moveToTeam(first, bench)).at(-1)).toBe(`Connected to ${team}. 2 models are available.`);
  const published = await omp.readAgentFile(SNAPSHOT);
  expect(Object.keys(JSON.parse(published ?? "").rows).sort()).toEqual(["acme/coder", "acme/new"]);
  release.resolve();
  const [, other] = await Promise.all(late);
  // The old service did answer.
  const answered = bench.proxy.requests.filter(
    ({ port, client }) => port === "main" && client.status === 200,
  );
  expect(answered).toHaveLength(4);
  expect(notices(other?.frames ?? []).join()).toContain("Run /cpa refresh again");
  expect(await omp.readAgentFile(SNAPSHOT)).toBe(published);

  // What the other process still offers from before is refused.
  const sent = () => bench.proxy.requests.filter(({ method }) => method === "POST");
  for (const modelId of ["acme/coder", "acme/writer"]) {
    await second.request({ type: "set_model", provider: "cliproxyapi", modelId });
    const { status, error } = await second.prompt("Hello");
    expect([modelId, status, error]).toEqual([modelId, "error", expect.stringContaining("/cpa refresh")]);
  }
  expect(sent()).toEqual([]);

  expect((await command(second, "/cpa refresh")).at(-1)).toContain("The model list is up to date.");
  for (const rpc of [first, second]) {
    await rpc.request({ type: "set_model", provider: "cliproxyapi", modelId: "acme/coder" });
    expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
  }
  expect(sent()).toMatchObject(
    [1, 2].map(() => ({ port: "team", path: expect.stringMatching(/\/v1\/chat\/completions$/) })),
  );
  expect(new Set(destinations(bench))).toEqual(new Set(["main:primary", "team:secondary"]));
});
