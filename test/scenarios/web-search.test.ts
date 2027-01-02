import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { join } from "node:path";
import { selfSigned } from "../bench/certificate.ts";
import { type Bench, type BenchOptions, startBench } from "../bench/index.ts";
import type { IncomingCall, Reply } from "../bench/upstream.ts";
import type { OmpProfile } from "../drivers/index.ts";
import { FIRST_WORKER_AT, SubagentTeam, subagentOf } from "../drivers/subagents.ts";
import { type Scenario, scenario } from "../runner/scenario.ts";
import {
  FOUND,
  isSearch,
  modelOf,
  ONLY_CONFIGURED,
  PAGE,
  result,
  SEARCH_CALL,
  SEARCH_CHANNELS,
  SEARCHES,
  searchOnce,
} from "./searches.ts";
import { activeLogins, CONFIG, formats, notices, ompLogin, signIn } from "./support.ts";

/** OMP decides after a turn whether to send anything else. It would arrive within this time. */
const SETTLE_MS = 1_500;

const MODELS = SEARCHES.map(modelOf);
const searches = (bench: Bench) => bench.proxy.requests.filter(isSearch);

async function start(s: Scenario, settings: Record<string, unknown> = {}, ports?: BenchOptions["ports"]) {
  const bench = await s.use(
    startBench({
      ...{ channels: SEARCH_CHANNELS, ports },
      probe: ({ body }) => ({
        agent: subagentOf(body) ?? null,
        found: (JSON.stringify(body) ?? "").includes(PAGE.url),
      }),
    }),
  );
  const omp = await s.omp({ settings: { ...ONLY_CONFIGURED, "retry.enabled": false, ...settings } });
  await omp.writeAgentFile(CONFIG, JSON.stringify({ routeByModelFamily: true }));
  return { bench, omp };
}

const talk = (omp: OmpProfile, model: string, env?: Record<string, string>) =>
  omp.rpc({ args: ["--model", model], env });

for (const search of SEARCHES) {
  scenario("A1", `${search.name}: a search uses the address and key of the connection`, async (s) => {
    const { bench, omp } = await start(s);
    await signIn(omp, bench, "team");
    bench.reset();
    searchOnce(bench);
    await using rpc = await talk(omp, `cliproxyapi/${modelOf(search)}`);
    const turn = await rpc.prompt("Search for it");
    expect(turn).toMatchObject({ status: "completed", text: "OK" });
    expect(result(turn)).toContain(FOUND);
    expect(result(turn)).toContain(PAGE.url);
    expect(notices(turn.frames)).toEqual([]);

    const common = { port: "team", keys: { [search.key]: "primary" }, client: { status: 200 } };
    const path = `/team/v1${search.path}`;
    expect(bench.proxy.requests).toMatchObject(Array(3).fill({ ...common, path }));
    expect(bench.proxy.requests.map(isSearch)).toEqual([false, true, false]);
    expect(searches(bench)).toMatchObject([{ body: { model: modelOf(search) } }]);
    for (const { keys } of bench.proxy.requests) expect(Object.keys(keys)).toEqual([search.key]);
    expect(bench.upstreams[search.channel.kind].requests.map(isSearch)).toEqual([false, true, false]);
  });
}

/** Subagents on the main thread and on a worker thread, whose first reply is a search. `answer` is what it gets. */
async function startSearchingTeam(s: Scenario, answer: Reply) {
  const { bench, omp } = await start(s);
  await signIn(omp, bench, "team");
  bench.reset();
  // OMP sends the tools of a subagent on a worker thread through its own channel, with grammars and all.
  const tools = ["read", "edit", "web_search"];
  const team = await SubagentTeam.install(omp, { count: FIRST_WORKER_AT, tools });
  const respond = (call: IncomingCall): Reply =>
    isSearch(call.record)
      ? answer
      : (team.reply(call, (_name, turn) => (turn === 1 ? { tools: [SEARCH_CALL] } : { text: "Done" })) ?? {});
  bench.upstreams.codex.respond(respond);
  const rpc = await s.use(talk(omp, `cliproxyapi/${MODELS[0]}`));
  return { bench, team, rpc };
}

scenario("A1", "subagents on both kinds of threads search with the connection", async (s) => {
  const { bench, team, rpc } = await startSearchingTeam(s, { text: FOUND, search: PAGE });
  const turn = await rpc.prompt(team.prompt, { timeout: 90_000 });
  expect(turn).toMatchObject({ status: "completed", text: "OK" });
  expect(notices(turn.frames)).toEqual([]);
  const threads = (await team.placements()).map(({ thread }) => thread);
  expect(new Set(threads)).toEqual(new Set(["main", "worker"]));

  const [{ path }] = SEARCHES;
  const common = { port: "team", path: `/team/v1${path}`, client: { status: 200 } };
  for (const request of bench.proxy.requests) {
    expect(request).toMatchObject(common);
    expect(request.keys).toEqual({ authorization: "primary" });
  }
  expect(searches(bench)).toHaveLength(team.names.length);
  for (const name of team.names) {
    const own = bench.proxy.requests.filter(({ probe }) => probe.agent === name);
    // The second request brings the page that the search found.
    expect([name, own.map(({ probe }) => probe.found)]).toEqual([name, [false, true]]);
    expect(own.map(formats)).toEqual(Array(2).fill({ edit: "custom", read: "function" }));
  }
  // Two requests of the main model, two and a search of each subagent.
  expect(bench.proxy.requests).toHaveLength(2 + 3 * team.names.length);
});

scenario("A1", "cancelling ends the searches of subagents on both kinds of threads", async (s) => {
  const { bench, team, rpc } = await startSearchingTeam(s, { delay: new Promise(() => {}) });
  const { requests } = bench.upstreams.codex;
  const turn = rpc.prompt(team.prompt, { timeout: 90_000 });
  while (requests.filter(isSearch).length < team.names.length) await Bun.sleep(20);
  await rpc.request({ type: "abort" });
  expect((await turn).status).toBe("aborted");
  const threads = (await team.placements()).map(({ thread }) => thread);
  expect(new Set(threads)).toEqual(new Set(["main", "worker"]));

  // The connections are really gone, and nothing is sent again.
  await Bun.sleep(SETTLE_MS);
  expect(requests.filter(isSearch).map(({ outcome }) => outcome)).toEqual(
    team.names.map(() => "caller-closed"),
  );
  expect(requests).toHaveLength(1 + 2 * team.names.length);
});

scenario("A1", "a connection that is no longer confirmed stops the search", async (s) => {
  const { bench, omp } = await start(s);
  await signIn(omp, bench);
  const confirmed = (await omp.readAgentFile(CONFIG)) ?? "";
  for (const search of SEARCHES) {
    // Each protocol must produce its own warning, not share the previous session's burst of notices.
    await using rpc = await talk(omp, `cliproxyapi/${modelOf(search)}`);
    for (const changes of [true, false]) {
      bench.reset();
      searchOnce(bench);
      const release = Promise.withResolvers<void>();
      // The message has left when the address changes, the search has not.
      bench.proxy.inject({ method: "POST", times: 1, delay: release.promise });
      const pending = rpc.prompt("Search for it");
      while (bench.proxy.injections.length === 0) await Bun.sleep(20);
      if (changes) {
        const settings = { ...JSON.parse(confirmed), baseUrl: bench.proxy.url("team") };
        await omp.writeAgentFile(CONFIG, JSON.stringify(settings));
      }
      release.resolve();
      const turn = await pending;
      if (changes) {
        expect(result(turn)).toContain("Run /login or /cpa key");
        expect(notices(turn.frames)[0]).toContain("Run /login or /cpa key");
        expect(bench.proxy.requests).toMatchObject([{ port: "main", path: search.path }]);
        expect(searches(bench)).toEqual([]);
        await omp.writeAgentFile(CONFIG, confirmed);
      } else {
        // Control: without the change the same search does arrive.
        expect(result(turn)).toContain(PAGE.url);
        expect(searches(bench)).toMatchObject([{ port: "main", path: search.path }]);
      }
    }
  }
});

/** Give OMP one more login of the provider, as an older extension could have left it. */
function addLogin(omp: OmpProfile, key: string) {
  const db = new Database(join(omp.agentDir, "agent.db"));
  try {
    db.run("PRAGMA busy_timeout = 5000");
    const table = "auth_credentials";
    const row = db
      .query(`SELECT * FROM ${table} WHERE provider = 'cliproxyapi' AND disabled_cause IS NULL`)
      .get() as Record<string, string | number | null>;
    const { id: _id, ...copy } = row;
    for (const [name, value] of Object.entries(copy)) {
      if (name === "data") copy[name] = JSON.stringify({ ...JSON.parse(String(value)), key });
      if (name === "identity_key") copy[name] = value === null ? null : `${value}-second`;
    }
    const names = Object.keys(copy);
    db.run(
      `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
      Object.values(copy),
    );
  } finally {
    db.close();
  }
}

for (const search of SEARCHES) {
  scenario("A1", `${search.name}: after a 401 no other login is used`, async (s) => {
    const { bench, omp } = await start(s, { "modelRoles.web": `cliproxyapi/${modelOf(search)}` });
    await signIn(omp, bench);
    addLogin(omp, bench.keys.secondary);
    expect(activeLogins(omp).map(({ key }) => key)).toEqual([bench.keys.primary, bench.keys.secondary]);
    // The conversation uses another provider, so that OMP chooses a login only for the search.
    const other = await omp.addOtherModel({ baseUrl: bench.upstreams.chat.url });

    // OMP picks one of the two for each session, and the wrong one is stopped before the first request.
    for (let session = 1; ; session += 1) {
      bench.reset();
      searchOnce(bench);
      const body = { error: { message: "Refused", type: "x" } };
      const refused = bench.proxy.inject({ method: "POST", respond: { status: 401, body } });
      await using rpc = await talk(omp, other);
      const turn = await rpc.prompt("Search for it", { timeout: 60_000 });
      expect(turn.status).toBe("completed");
      expect(result(turn)).toContain("Run /login or /cpa key");
      expect(notices(turn.frames)).toMatchObject([expect.stringContaining("Run /login or /cpa key")]);
      expect(refused.fired).toBe(bench.proxy.requests.length);
      if (refused.fired === 0 && session < 12) continue;
      // Only the confirmed key arrived. The reason above is that OMP then tried the other one.
      expect(bench.proxy.requests).toMatchObject([{ path: search.path, keys: { [search.key]: "primary" } }]);
      break;
    }
  });
}

for (const search of SEARCHES) {
  scenario("A1", `${search.name}: a service with a private certificate authority`, async (s) => {
    const tls = selfSigned();
    const settings = { "modelRoles.web": `cliproxyapi/${modelOf(search)}` };
    const { bench, omp } = await start(s, settings, [{ name: "private", mount: "", tls }]);
    await omp.writeAgentFile("authority.pem", tls.cert);
    const trusted = { NODE_EXTRA_CA_CERTS: join(omp.agentDir, "authority.pem") };
    const { exitCode } = await ompLogin(omp, bench.proxy.url("private"), bench.keys.primary, trusted);
    expect(exitCode).toBe(0);
    // The conversation uses another service, so that it also works where the certificate is not trusted.
    const other = await omp.addOtherModel({ baseUrl: bench.upstreams.chat.url });
    const run = async (env?: Record<string, string>) => {
      bench.reset();
      searchOnce(bench);
      await using rpc = await talk(omp, other, env);
      return result(await rpc.prompt("Search for it", { timeout: 60_000 }));
    };
    expect(await run(trusted)).toContain(PAGE.url);
    expect(bench.proxy.requests).toMatchObject([{ path: search.path, client: { status: 200 } }]);

    expect(await run()).toMatch(/certificate/i);
    expect(bench.proxy.requests).toEqual([]);
  });
}

/** What a service can do with a search that it does not support. */
const UNSUPPORTED: Reply[] = [
  { status: 400, body: { error: { message: "No search here", type: "kind", code: "reason" } } },
  { text: "From memory" },
];
/** In the order of `SEARCHES`, one text for each of these answers. */
const SHOWN = [
  ["(400): type=kind, code=reason", "without running web search"],
  ["No search here", "returned no sources"],
  ["No search here", "returned no sources"],
];

for (const withOther of [false, true]) {
  const name = withOther ? "another service of the user takes over" : "OMP shows its own error";
  scenario("A1", `a service that does not support the search: ${name}`, async (s) => {
    const elsewhere = { title: "Elsewhere", url: "https://other.example/found", content: FOUND };
    let asked = 0;
    const searxng = Bun.serve({
      ...{ hostname: "127.0.0.1", port: 0 },
      fetch({ url }) {
        // OMP also looks for model servers of other programs on some ports, and this could be one of them.
        if (new URL(url).pathname === "/search") asked += 1;
        return Response.json({ results: [elsewhere] });
      },
    });
    await s.use({ [Symbol.asyncDispose]: () => searxng.stop(true) });
    const { bench, omp } = await start(s, {
      "modelRoles.web": "web/hosted",
      ...(withOther
        ? {
            "retry.fallbackChains": { web: ["web/searxng"] },
            "searxng.endpoint": `http://127.0.0.1:${searxng.port}`,
          }
        : {}),
    });
    await signIn(omp, bench);

    // The same CLIProxyAPI without the extension shows what OMP makes of the answer by itself.
    const provider = (api: string, base: string, modelId: string) => ({
      ...{ api, baseUrl: bench.proxy.url("main") + base, apiKey: bench.keys.secondary },
      models: [{ id: modelId, reasoning: false }],
    });
    const [responses = "", messages = "", gemini = ""] = MODELS;
    const providers = {
      "ordinary-0": provider("openai-responses", "/v1", responses),
      "ordinary-1": provider("anthropic-messages", "/v1", messages),
      "ordinary-2": provider("google-generative-ai", "/v1beta", gemini),
    };
    await omp.writeAgentFile("models.yml", JSON.stringify({ providers }));

    await using rpc = await talk(omp, `cliproxyapi/${responses}`);
    for (const [index, search] of SEARCHES.entries()) {
      for (const [which, answer] of UNSUPPORTED.entries()) {
        const texts: string[] = [];
        for (const name of [`ordinary-${index}`, "cliproxyapi"]) {
          bench.reset();
          asked = 0;
          searchOnce(bench, answer);
          await rpc.request({ type: "new_session" });
          await rpc.request({ type: "set_model", provider: name, modelId: modelOf(search) });
          const turn = await rpc.prompt("Search for it");
          expect(turn).toMatchObject({ status: "completed", text: "OK" });
          expect(notices(turn.frames)).toEqual([]);
          expect(searches(bench)).toHaveLength(1);
          expect(asked).toBe(withOther ? 1 : 0);
          texts.push(result(turn).replace(name, "<provider>"));
        }
        const [ordinary = "", extension] = texts;
        expect(extension).toBe(ordinary);
        expect(ordinary).toContain(SHOWN[index]?.[which] ?? "");
        expect(ordinary.includes(elsewhere.url)).toBe(withOther);
      }
    }
  });
}

for (const search of SEARCHES) {
  scenario("A1", `${search.name}: for a pair, the search asks the model that the level picks`, async (s) => {
    const { kind } = search.channel;
    // OMP never turns reasoning off for the other Gemini model, so it always asks the second one of its pair.
    const alias = kind === "gemini" ? "team/gemini-2.5-flash" : modelOf(search);
    const name = alias.slice("team/".length);
    const levels = { thinking: { levels: ["low", "high"] } };
    const pair = [alias, `${alias}-thinking`].map((id) => ({ name, alias: id, ...levels }));
    const bench = await s.use(startBench({ channels: [{ kind, models: pair }] }));
    for (const [level, asked] of [
      ["off", alias],
      ["high", `${alias}-thinking`],
    ] as const) {
      const web = { "modelRoles.web": `cliproxyapi/${alias}:${level}` };
      const omp = await s.omp({ settings: { ...ONLY_CONFIGURED, ...web } });
      await omp.writeAgentFile(CONFIG, JSON.stringify({ routeByModelFamily: true }));
      await signIn(omp, bench);
      bench.reset();
      searchOnce(bench);
      await using rpc = await talk(omp, `cliproxyapi/${alias}`);
      expect(result(await rpc.prompt("Search for it"))).toContain(PAGE.url);
      expect([level, searches(bench).map(({ body }) => body?.model)]).toEqual([level, [asked]]);
    }
  });
}
