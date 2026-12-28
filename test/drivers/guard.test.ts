import { expect, test } from "bun:test";
import { type Bench, DEFAULT_CHANNELS, startBench } from "../bench/index.ts";
import { ENHANCED_CATALOG } from "../bench/proxy.ts";
import { CONFIG, ompLogin, SNAPSHOT, signIn } from "../scenarios/support.ts";
import { OmpProfile } from "./profile.ts";
import type { RpcSession } from "./rpc.ts";
import { FIRST_WORKER_AT, SubagentTeam } from "./subagents.ts";

// Where the released OMP sends the saved key, and where its text can be read afterwards. The conditions one
// by one are in the unit tests. This is what only the real host shows: its settings, processes and files.

const TIMEOUT = 180_000;
const MODEL = "acme/coder";
/** Uses Chat Completions while routing by owner is on. */
const CHAT_MODEL = "acme/writer";
const CLAUDE_MODEL = "acme/thinker";
const GEMINI_MODEL = "acme/gem";
const GEMINI_PATH = `/v1beta/models/${GEMINI_MODEL}:streamGenerateContent?alt=sse`;
const CHANNELS = [
  ...DEFAULT_CHANNELS,
  { kind: "claude" as const, models: [{ name: "claude-test", alias: CLAUDE_MODEL }] },
  { kind: "gemini" as const, models: [{ name: "gemini-test", alias: GEMINI_MODEL }] },
];
const POST = { method: "POST", path: "/v1/responses" };
const BY_OWNER = JSON.stringify({ routeByModelFamily: true });

const posts = (bench: Bench) => bench.proxy.requests.filter(({ method }) => method === "POST");
const start = () => OmpProfile.create({ settings: { "providers.webKeyless": false } });
const select = { args: ["--model", `cliproxyapi/${MODEL}`] };

test(
  "keys in the headers of modelOverrides are left out, everything else in them is sent",
  async () => {
    await using bench = await startBench({ channels: CHANNELS });
    await using omp = await start();
    const { secondary } = bench.keys;
    const headers = {
      Authorization: `Bearer ${secondary}`,
      "X-Api-Key": secondary,
      "x-goog-api-key": secondary,
      "Cf-Aig-Authorization": `Bearer ${secondary}`,
      "x-kept": "1",
    };
    const direct = {
      ...{ baseUrl: `${bench.proxy.url("main")}/v1`, api: "openai-responses", apiKey: "sk-unused-key" },
      models: [{ id: MODEL, reasoning: false, headers }],
    };
    const modelOverrides = Object.fromEntries(
      [MODEL, CHAT_MODEL, CLAUDE_MODEL, GEMINI_MODEL].map((id) => [id, { headers }]),
    );
    const providers = { cliproxyapi: { modelOverrides }, direct };
    await omp.writeAgentFile("models.yml", JSON.stringify({ providers }));
    await omp.writeAgentFile(CONFIG, BY_OWNER);
    await signIn(omp, bench);

    await using rpc = await omp.rpc(select);
    for (const [modelId, path, header] of [
      [MODEL, "/v1/responses", "authorization"],
      [CHAT_MODEL, "/v1/chat/completions", "authorization"],
      [CLAUDE_MODEL, "/v1/messages?beta=true", "authorization"],
      [GEMINI_MODEL, GEMINI_PATH, "x-goog-api-key"],
    ] as const) {
      bench.reset();
      await rpc.request({ type: "set_model", provider: "cliproxyapi", modelId });
      expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
      const sent = posts(bench);
      expect(sent).toMatchObject([{ path, headers: expect.arrayContaining(["x-kept"]) }]);
      expect(sent[0]?.keys).toEqual({ [header]: "primary" });
    }

    // Control: a provider without the extension does send all of them, and the receiver sees it.
    bench.reset();
    await rpc.request({ type: "set_model", provider: "direct", modelId: MODEL });
    await rpc.prompt("Hello");
    const [unguarded] = posts(bench);
    const everywhere = {
      authorization: "secondary",
      "x-api-key": "secondary",
      "x-goog-api-key": "secondary",
      "cf-aig-authorization": "secondary",
    };
    expect(unguarded?.keys).toEqual(everywhere);
  },
  TIMEOUT,
);

test(
  "a WebSocket gets only the saved key and is not opened anywhere else after a redirect",
  async () => {
    await using bench = await startBench();
    await using omp = await OmpProfile.create({
      settings: { "providers.openaiResponsesWebsockets": true, "retry.enabled": false },
    });
    const { secondary } = bench.keys;
    const headers = { Authorization: `Bearer ${secondary}`, "X-Api-Key": secondary, "x-kept": "1" };
    const modelOverrides = { [MODEL]: { headers } };
    const providers = { cliproxyapi: { modelOverrides } };
    await omp.writeAgentFile("models.yml", JSON.stringify({ providers }));
    await signIn(omp, bench);

    for (const port of ["team", "main"]) {
      bench.reset();
      const to = `${bench.proxy.url(port)}/v1/moved`;
      using redirected = bench.proxy.inject({ upgrade: true, times: 1, redirect: { status: 308, to } });
      await using rpc = await omp.rpc(select);
      expect(await rpc.prompt("Hello")).toMatchObject({
        ...{ status: "error", error: expect.stringContaining("308") },
      });
      expect(redirected.fired).toBe(1);
      const handshake = {
        ...{ port: "main", upgrade: true, path: "/v1/responses" },
        ...{ keys: { authorization: "primary" }, headers: expect.arrayContaining(["x-kept"]) },
      };
      expect(bench.proxy.requests).toMatchObject([handshake]);
      expect(Object.keys(bench.proxy.requests[0]?.keys ?? {})).toEqual(["authorization"]);

      // Control: the next message of the same session does open one.
      expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
      expect(bench.proxy.requests.slice(1)).toMatchObject([{ ...handshake, client: { status: 101 } }]);
    }
  },
  TIMEOUT,
);

/** An answer after which OMP's adapter sends the same message again with another effort. */
const rejection = (effort: string, instead: string) => ({
  status: 400,
  body: {
    error: {
      message: `level "${effort}" not supported, valid levels: ${instead}`,
      type: "invalid_request_error",
    },
  },
});

test(
  "when another process signs in elsewhere, the second request of a message goes to neither service",
  async () => {
    await using bench = await startBench();
    await using omp = await start();
    await signIn(omp, bench);
    await using rpc = await omp.rpc(select);
    await rpc.prompt("Hello");
    const effort = posts(bench)[0]?.body?.effort ?? "";
    expect(effort).not.toBe("high");

    // Control: without the change there is a second request.
    bench.reset();
    bench.proxy.inject({ ...POST, times: 1, respond: rejection(effort, "high") });
    expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed" });
    expect(posts(bench).map(({ body }) => body?.effort)).toEqual([effort, "high"]);

    bench.reset();
    const release = Promise.withResolvers<void>();
    const held = bench.proxy.inject({
      ...{ ...POST, times: 1, delay: release.promise },
      respond: rejection("high", "medium"),
    });
    const turn = rpc.prompt("Hello");
    while (held.fired === 0) await Bun.sleep(20);
    const { exitCode } = await ompLogin(omp, bench.proxy.url("team"), bench.keys.secondary);
    expect(exitCode).toBe(0);
    release.resolve();
    expect(await turn).toMatchObject({ status: "error", error: expect.stringContaining("nothing") });
    expect(posts(bench)).toMatchObject([{ port: "main", keys: { authorization: "primary" } }]);

    // Whatever this session sends from now on, each service only ever gets its own key.
    await rpc.prompt("Hello");
    const pairs = bench.proxy.requests.map(({ port, keys }) => `${port}:${keys.authorization}`);
    expect(new Set(pairs)).toEqual(new Set(["main:primary", "team:secondary"]));
    expect(posts(bench).filter(({ port }) => port === "main")).toHaveLength(1);
  },
  TIMEOUT,
);

test.each([
  ["Responses", undefined, MODEL, "/v1/responses", ["/v1/models?client_version=pi"]],
  [
    "routing by owner and Chat Completions",
    ...([BY_OWNER, CHAT_MODEL, "/v1/chat/completions"] as const),
    ["/v1/models", "/v1/models?client_version=pi"],
  ],
  [
    "routing by owner and Messages",
    ...([BY_OWNER, CLAUDE_MODEL, "/v1/messages?beta=true"] as const),
    ["/v1/models", "/v1/models?client_version=pi"],
  ],
  [
    "routing by owner and Gemini",
    ...([BY_OWNER, GEMINI_MODEL, GEMINI_PATH] as const),
    ["/v1/models", "/v1/models?client_version=pi"],
  ],
] as const)(
  "neither a sign-in nor a message follows a redirect with %s",
  async (_name, config, model, path, lists) => {
    await using bench = await startBench({ channels: CHANNELS });
    await using omp = await start();
    if (config) await omp.writeAgentFile(CONFIG, config);
    const main = bench.proxy.url("main");
    const destinations = [`${bench.proxy.url("team")}/v1/moved`, `${main}/v1/moved`];
    const paths = () => bench.proxy.requests.map(({ port, path }) => `${port} ${path}`);

    for (const to of destinations) {
      using redirected = bench.proxy.inject({ path: /^\/v1\/models/, redirect: { status: 308, to } });
      const { exitCode, output } = await ompLogin(omp, main, bench.keys.primary);
      expect(exitCode).not.toBe(0);
      expect(output.replace(/\s+/g, "")).toContain("redirectstoanotheraddress(HTTP308)");
      expect(redirected.fired).toBe(lists.length);
      expect(paths().sort()).toEqual(lists.map((list) => `main ${list}`));
      bench.reset();
    }
    expect(await omp.readAgentFile(CONFIG)).toBe(config);

    await signIn(omp, bench);
    await using rpc = await omp.rpc({ args: ["--model", `cliproxyapi/${model}`] });
    for (const to of destinations) {
      bench.reset();
      bench.proxy.inject({ method: "POST", path, redirect: { to } });
      expect(await rpc.prompt("Hello")).toMatchObject({
        status: "error",
        error: expect.stringContaining("307"),
      });
      expect(paths()).toEqual([`main ${path}`]);

      // Control: a client that follows the same answer does arrive there.
      await (await fetch(main + path, { method: "POST", body: "{}" })).text();
      expect(paths()).toHaveLength(3);
      expect(paths().at(-1)).toEndWith("/v1/moved");
    }
  },
  TIMEOUT,
);

test(
  "a key from --api-key is not sent, although the service would accept it",
  async () => {
    await using bench = await startBench();
    await using omp = await start();
    await signIn(omp, bench);
    bench.reset();
    const withKey = { args: [...select.args, "--api-key", bench.keys.secondary] };
    {
      await using rpc = await omp.rpc(withKey);
      expect(await rpc.prompt("Hello")).toMatchObject({
        status: "error",
        error: expect.stringContaining("cannot use a key from --api-key"),
      });
      expect(JSON.stringify(rpc.frames)).not.toContain(bench.keys.secondary);
    }
    expect(bench.proxy.requests).toEqual([]);
    expect(await omp.filesContaining(bench.keys.secondary)).toEqual([]);

    // Control: with the saved key the same start does send a request.
    await using rpc = await omp.rpc(select);
    expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed" });
    expect(posts(bench)).toHaveLength(1);
  },
  TIMEOUT,
);

/** All texts of a session that a user, a script or a log could get hold of. */
async function finish(rpc: RpcSession) {
  const { stderr } = await rpc.close();
  return `${JSON.stringify(rpc.frames)}\n${stderr}`;
}

test(
  "the text of the key is only in OMP's store of logins, whatever went wrong",
  async () => {
    await using bench = await startBench();
    await using omp = await OmpProfile.create({
      settings: { "providers.webKeyless": false, "retry.enabled": false },
    });
    // Lets OMP start even when CLIProxyAPI offers no model.
    await omp.addOtherModel();
    await signIn(omp, bench);
    const { primary } = bench.keys;
    const saved = (await omp.readAgentFile(CONFIG)) ?? "";
    // The key in the target of a redirect is something a server can do, and OMP must not show it.
    const redirect = { to: `${bench.proxy.url("team")}/v1/moved?key=${primary}` };
    let told = "";

    {
      const rpc = await omp.rpc(select);
      expect(await rpc.prompt("MARKER-IN-A-MESSAGE")).toMatchObject({ status: "completed" });
      for (const command of ["/cpa", "/cpa url", "/cpa url extra", "/cpa unknown"]) await rpc.prompt(command);
      for (const injection of [
        { redirect },
        { respond: { status: 400, body: { error: { message: "refused" } } } },
        { respond: { status: 401, body: { error: "Invalid API key" } } },
        { respond: { status: 403, body: "denied" } },
        { respond: { status: 503, body: "busy" } },
        { cut: "before-headers" },
      ] as const) {
        using injected = bench.proxy.inject({ ...POST, ...injection });
        expect(await rpc.prompt("Hello")).toMatchObject({ status: "error" });
        expect(injected.fired).toBe(1);
      }
      expect(posts(bench).every(({ keys }) => keys.authorization === "primary")).toBe(true);
      bench.reset();
      for (const content of [
        JSON.stringify({ ...JSON.parse(saved), baseUrl: bench.proxy.url("team") }),
        "{",
        "{}",
      ]) {
        await omp.writeAgentFile(CONFIG, content);
        expect(await rpc.prompt("Hello")).toMatchObject({ status: "error" });
        await rpc.prompt("/cpa");
        const printed = await omp.print("Hello", select);
        expect(printed.exitCode).not.toBe(0);
        told += printed.stdout + printed.stderr;
      }
      expect(bench.proxy.requests).toEqual([]);
      told += await finish(rpc);
    }
    await omp.writeAgentFile(CONFIG, saved);

    // OMP reports a failed refresh itself, in its log.
    for (const injection of [
      { redirect },
      { respond: { status: 500, body: "broken" } },
      { cut: "before-headers" },
      { respond: { status: 401, body: { error: "Invalid API key" } } },
    ] as const) {
      await omp.forgetModels();
      using injected = bench.proxy.inject({ path: ENHANCED_CATALOG, ...injection });
      const rpc = await omp.rpc();
      while (injected.fired === 0) await Bun.sleep(20);
      await rpc.prompt("/cpa");
      told += await finish(rpc);
    }

    expect(told).not.toContain(primary);
    // Control: what the user was told is in there, from the session and from print mode.
    for (const text of ["not confirmed", "settings file is damaged", "rejected the API key", "307"])
      expect(told).toContain(text);

    const files = await omp.filesContaining(primary);
    expect(files).toContain("home/.omp/agent/agent.db");
    for (const path of files) expect(path).toMatch(/^home\/\.omp\/agent\/agent\.db/);
    // Control: the same search finds a message in the session and in OMP's record of the request that got a
    // 400, and the reasons of the failed refreshes in OMP's log.
    const written = await omp.filesContaining("MARKER-IN-A-MESSAGE");
    expect(written).toContainEqual(expect.stringMatching(/\/sessions\/.*\.jsonl$/));
    expect(written).toContainEqual(expect.stringContaining("/logs/http-400-requests/"));
    for (const reason of ["HTTP 307", "HTTP 500", "rejected this API key"])
      expect(await omp.filesContaining(reason)).toContainEqual(
        expect.stringMatching(/\/logs\/omp\..*\.log$/),
      );

    // The files of the extension do not hold it in another form either.
    const own = `${await omp.readAgentFile(CONFIG)}${await omp.readAgentFile(SNAPSHOT)}`;
    const bytes = Buffer.from(primary);
    for (const form of [primary.slice(9), bytes.toString("base64").slice(0, 40), bytes.toString("hex")])
      expect(own).not.toContain(form);
  },
  TIMEOUT,
);

test(
  "a subagent in a worker thread does not follow a redirect either",
  async () => {
    // OMP takes the request apart, hands it to the worker and puts it together again there.
    const assigned = /Assignment for (team\d+-\d+)\./;
    await using bench = await startBench({
      probe: ({ body }) => ({ agent: assigned.exec(JSON.stringify(body))?.[1] ?? null }),
    });
    await using omp = await start();
    await signIn(omp, bench);
    const team = await SubagentTeam.install(omp, { count: FIRST_WORKER_AT, tools: ["read"] });
    await using rpc = await omp.rpc(select);
    bench.reset();
    const read = { tools: [{ name: "read", arguments: { path: "missing.txt" } }] };
    bench.upstreams.codex.respond((call) => team.reply(call, () => read) ?? {});
    // Every subagent asks once and is answered. Its next request, with the result of the tool, is redirected.
    const to = `${bench.proxy.url("team")}/v1/moved`;
    void team.started.then(() => bench.proxy.inject({ ...POST, redirect: { to } }));
    await rpc.prompt(team.prompt, { timeout: 90_000 });

    const redirected = bench.proxy.requests.filter(({ client }) => client.status === 307);
    const agents = new Set(redirected.map(({ probe }) => probe.agent));
    const onWorker = (await team.placements()).filter(({ thread }) => thread === "worker");
    expect(onWorker).not.toEqual([]);
    for (const { name } of onWorker) expect(agents).toContain(name);
    expect(redirected.every(({ keys }) => keys.authorization === "primary")).toBe(true);
    expect(bench.proxy.requests.filter(({ port }) => port === "team")).toEqual([]);

    // Control: the redirect still leads there for a client that follows it.
    const init = { method: "POST", body: "{}" };
    await (await fetch(`${bench.proxy.url("main")}/v1/responses`, init)).text();
    expect(bench.proxy.requests.filter(({ port }) => port === "team")).toHaveLength(1);
  },
  TIMEOUT,
);
