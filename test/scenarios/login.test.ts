import { expect } from "bun:test";
import { join } from "node:path";
import { selfSigned } from "../bench/certificate.ts";
import { type Bench, startBench } from "../bench/index.ts";
import { ENHANCED_CATALOG } from "../bench/proxy.ts";
import { copyExtension, temporaryDirectory } from "../drivers/fixtures.ts";
import type { OmpProfile, TuiSession } from "../drivers/index.ts";
import { scenario } from "../runner/scenario.ts";
import { CONFIG, ompLogin, SNAPSHOT, wrapped } from "./support.ts";

/** What OMP adds to a prompt for the user's answer. It is only there while the question is open. */
const KEY_QUESTION = /API key for[\s\S]*to submit/;

/** Answer the questions of `/login`. Without an address, only Enter is pressed. */
async function answerLogin(tui: TuiSession, key: string, address = "") {
  await tui.submit("/login cliproxyapi");
  await tui.answer("CLIProxyAPI address", address);
  await tui.waitFor(KEY_QUESTION);
  await tui.typeSecret(key);
  tui.press("enter");
}

async function expectSignedIn(omp: OmpProfile, tui: TuiSession, bench: Bench, root: string) {
  await tui.waitFor(`Connected to ${root}. 2 models are available.`);
  // OMP returns to the composer only now. Anything typed earlier is lost.
  await tui.waitFor("Credentials saved to");
  // One request confirms the connection and also supplies the model list.
  expect(bench.proxy.requests).toMatchObject([
    { method: "GET", path: expect.stringMatching(ENHANCED_CATALOG), keys: { authorization: "primary" } },
  ]);

  await tui.submit("/model");
  await tui.waitFor("acme/coder");
  await tui.waitFor("acme/writer");
  tui.press("escape");

  const { binding, ...settings } = JSON.parse((await omp.readAgentFile(CONFIG)) ?? "");
  expect(binding).toEqual({ salt: expect.any(String), digest: expect.any(String) });
  const row = {
    api: "openai-responses",
    websockets: expect.any(Boolean),
    grammarTools: expect.any(Boolean),
    announced: expect.any(Object),
  };
  expect(JSON.parse((await omp.readAgentFile(SNAPSHOT)) ?? "")).toEqual({
    digest: binding.digest,
    mode: "default",
    fetchedAt: expect.any(String),
    rows: { "acme/coder": row, "acme/writer": row },
  });

  await tui.submit("/cpa");
  await tui.waitFor("CLIProxyAPI is connected.");
  await tui.waitFor(`Address: ${root}`);
  expect(bench.proxy.requests).toHaveLength(1);

  // The key is where OMP keeps logins, and nowhere else: not on the screen, in settings, snapshot or logs.
  expect(tui.everShown(bench.keys.primary)).toBe(false);
  expect(await tui.exit()).toBe(0);
  const files = await omp.filesContaining(bench.keys.primary);
  expect(files.length).toBeGreaterThan(0);
  for (const path of files) expect(path).toMatch(/^home\/\.omp\/agent\/agent\.db/);
  return settings;
}

scenario("C1", "Enter takes the default address", async (s) => {
  const root = "http://127.0.0.1:8317";
  const bench = await s.use(startBench({ ports: [{ name: "default", mount: "", port: 8317 }] }));
  const omp = await s.omp();
  const tui = await omp.tui();
  await answerLogin(tui, bench.keys.primary);
  expect(tui.everShown(`CLIProxyAPI address (press Enter for ${root})`)).toBe(true);
  expect(await expectSignedIn(omp, tui, bench, root)).toEqual({ baseUrl: root, routeByModelFamily: false });
});

scenario("C1", "a pasted address with /v1", async (s) => {
  const bench = await s.use(startBench());
  const root = bench.proxy.url("main");
  const omp = await s.omp();
  await omp.writeAgentFile(CONFIG, JSON.stringify({ future: { kept: true } }));
  const tui = await omp.tui();
  await tui.submit("/login cliproxyapi");
  await tui.waitFor("CLIProxyAPI address");
  tui.paste(`${root}/v1`);
  await tui.waitFor(`${root}/v1`);
  tui.press("enter");
  await tui.waitFor(KEY_QUESTION);
  await tui.typeSecret(bench.keys.primary, { paste: true });
  tui.press("enter");
  expect(await expectSignedIn(omp, tui, bench, root)).toEqual({
    baseUrl: root,
    routeByModelFamily: false,
    future: { kept: true },
  });
});

const savedAddress = async (omp: OmpProfile) => JSON.parse((await omp.readAgentFile(CONFIG)) ?? "{}").baseUrl;

scenario("C1", "a second copy of the extension changes nothing", async (s) => {
  const bench = await s.use(startBench());
  const root = bench.proxy.url("main");
  const directory = await s.use(temporaryDirectory());
  const copy = join(await copyExtension(directory.path, {}), "src/index.ts");
  const omp = await s.omp();
  const both = { args: ["--extension", copy] };

  await using tui = await omp.tui(both);
  await answerLogin(tui, bench.keys.primary, root);
  await expectSignedIn(omp, tui, bench, root);

  // Without a cached list OMP refreshes as soon as it starts, sometimes twice at the same time.
  await omp.forgetModels();
  bench.reset();
  await using _again = await omp.tui(both);
  while (bench.proxy.requests.length === 0) await Bun.sleep(20);
  await Bun.sleep(1_000);
  expect(bench.proxy.requests).toHaveLength(1);

  await using rpc = await omp.rpc(both);
  const { commands } = await rpc.request<{ commands: { name: string }[] }>({
    type: "get_available_commands",
  });
  expect(commands.filter(({ name }) => name === "cpa")).toHaveLength(1);
  const { providers } = await rpc.request<{ providers: { id: string }[] }>({ type: "get_login_providers" });
  expect(providers.filter(({ id }) => id === "cliproxyapi")).toHaveLength(1);
  expect(bench.proxy.requests).toHaveLength(1);

  // Control: the copy works by itself, so above there really were two.
  const alone = await s.omp({ extension: false });
  await alone.addOtherModel();
  await using single = await alone.rpc(both);
  const { frames } = await single.prompt("/cpa");
  expect(frames.find(({ method }) => method === "notify")?.message).toStartWith(
    "CLIProxyAPI is not connected.",
  );
});

scenario("C2", "every way to write the address of a mounted service", async (s) => {
  const ports = [
    { name: "team", mount: "/team" },
    { name: "deep", mount: "/team/v1" },
  ];
  const bench = await s.use(startBench({ ports }));
  const omp = await s.omp();
  for (const [port, ending, answers] of [
    ["team", "", [200]],
    ["team", "/", [200]],
    ["team", "/v1/", [200]],
    // Here `/v1` belongs to the mount, so the address without it is tried first and fails.
    ["deep", "", [404, 200]],
    // The address in use is not new, so it is taken as it is.
    ["deep", "//", [200]],
  ] as const) {
    bench.reset();
    const root = bench.proxy.url(port);
    const login = await ompLogin(omp, root + ending, bench.keys.primary);
    expect([port, ending, login.exitCode]).toEqual([port, ending, 0]);
    expect(login.output).toMatch(wrapped(`Connected to ${root}. 2 models are available.`));
    expect(await savedAddress(omp)).toBe(root);
    // The previous sign-in still has its models in OMP's cache, so OMP asks nothing before the questions.
    expect(bench.proxy.requests.map(({ client }) => client.status)).toEqual([...answers]);
  }
});

scenario("C2", "a private certificate authority", async (s) => {
  const tls = selfSigned();
  const bench = await s.use(startBench({ ports: [{ name: "private", mount: "", tls }] }));
  const root = bench.proxy.url("private");
  const omp = await s.omp();
  await omp.writeAgentFile("authority.pem", tls.cert);

  const untrusted = await ompLogin(omp, root, bench.keys.primary);
  expect(untrusted.exitCode).toBe(1);
  expect(untrusted.output).toMatch(wrapped("is not trusted. Set NODE_EXTRA_CA_CERTS"));
  expect(await omp.readAgentFile(CONFIG)).toBeUndefined();
  expect(bench.proxy.requests).toEqual([]);

  const env = { NODE_EXTRA_CA_CERTS: join(omp.agentDir, "authority.pem") };
  const trusted = await ompLogin(omp, root, bench.keys.primary, env);
  expect(trusted.exitCode).toBe(0);
  expect(trusted.output).toMatch(wrapped(`Connected to ${root}. 2 models`));
  expect(await savedAddress(omp)).toBe(root);
  expect(bench.proxy.requests).toHaveLength(1);
});

scenario("C2", "refused sign-ins say why and save nothing", async (s) => {
  const bench = await s.use(startBench());
  const root = bench.proxy.url("main");
  const { primary, rejected } = bench.keys;
  const omp = await s.omp({ env: { BENCH_VARIABLE_NAME: "another value" } });
  // Keep all the refusals in view so repeated diagnostics must appear once more.
  const tui = await omp.tui({ rows: 180 });
  const refuse = async (address: string, key: string, reason: string, requests: number) => {
    bench.proxy.requests.length = 0;
    const count = tui.screen().split(reason).length;
    await answerLogin(tui, key, address);
    await tui.waitFor(new RegExp(`(?:${RegExp.escape(reason)}[\\s\\S]*?){${count}}`));
    await tui.waitUntilGone("to submit");
    expect([reason, bench.proxy.requests.length]).toEqual([reason, requests]);
  };
  await refuse(root, rejected, "rejected this API key", 1);
  await refuse(`${root}/v1`, rejected, "rejected this API key", 1);
  await refuse("http://127.0.0.1:9", primary, "Cannot reach http://127.0.0.1:9", 0);
  for (const [respond, reason] of [
    [{ body: { object: "list", data: [{ id: "a" }] } }, "returned a model list without details"],
    [{ body: "<!doctype html><title>Welcome</title>" }, "but not with a CLIProxyAPI model list"],
  ] as const) {
    using injection = bench.proxy.inject({ path: ENHANCED_CATALOG, respond });
    await refuse(root, primary, reason, 1);
    expect(injection.fired).toBe(1);
  }
  await refuse(root, "sk-with space-inside", "contains a space, a line break", 0);
  await refuse(root, "!echo a-secret", "contains a space, a line break", 0);
  await refuse(root, "!whoami-or-else", "run an API key that starts with", 0);
  await refuse(root, "BENCH_VARIABLE_NAME", "the name of an environment variable", 0);

  // Too short to recognize as leaked, so these are typed without the check for hidden input.
  for (const [typed, reason] of [
    ["", "No API key was entered"],
    ["N/A", 'treats "N/A" as no API key'],
  ] as const) {
    await tui.submit("/login cliproxyapi");
    await tui.answer("CLIProxyAPI address", root);
    await tui.waitFor(KEY_QUESTION);
    tui.type(typed);
    tui.press("enter");
    await tui.waitFor(reason);
  }
  for (const [address, reason] of [
    ["127.0.0.1:8317", "Enter a full address"],
    ["http://name:word@127.0.0.1", "without a user name or password"],
    ["http://127.0.0.1/?a=1", 'without "?" or "#"'],
  ] as const) {
    await tui.submit("/login cliproxyapi");
    await tui.answer("CLIProxyAPI address", address);
    await tui.waitFor(reason);
  }

  expect(await omp.readAgentFile(CONFIG)).toBeUndefined();
  expect(await omp.readAgentFile(SNAPSHOT)).toBeUndefined();
  for (const key of [primary, rejected]) {
    expect(tui.everShown(key)).toBe(false);
    expect(await omp.filesContaining(key)).toEqual([]);
  }
  for (const { requests } of [bench.proxy, bench.upstreams.codex, bench.upstreams.chat]) {
    expect(requests.filter(({ method }) => method === "POST")).toEqual([]);
  }

  // The same session, address and key work once nothing is wrong.
  await answerLogin(tui, primary, root);
  await tui.waitFor(`Connected to ${root}.`);
  await tui.waitFor("Credentials saved to");
  expect(await omp.filesContaining(primary)).not.toEqual([]);
});

scenario("C2", "cancelling at any point keeps what was saved before", async (s) => {
  const bench = await s.use(startBench());
  const root = bench.proxy.url("main");
  const { primary, secondary } = bench.keys;
  const omp = await s.omp();
  const tui = await omp.tui();
  await answerLogin(tui, primary, root);
  await tui.waitFor(`Connected to ${root}.`);
  await tui.waitFor("Credentials saved to");
  const before = await omp.readAgentFile(CONFIG);
  bench.reset();

  await tui.submit("/login cliproxyapi");
  await tui.waitFor(`CLIProxyAPI address (press Enter for ${root})`);
  tui.press("escape");
  await tui.waitUntilGone("CLIProxyAPI address");

  await tui.submit("/login cliproxyapi");
  await tui.answer("CLIProxyAPI address", bench.proxy.url("team"));
  await tui.waitFor(KEY_QUESTION);
  await tui.typeSecret(secondary);
  tui.press("escape");
  await tui.waitUntilGone("API key for");
  expect(bench.proxy.requests).toEqual([]);

  // After the last answer, while the service has not answered yet.
  const release = Promise.withResolvers<void>();
  const held = bench.proxy.inject({ path: ENHANCED_CATALOG, delay: release.promise });
  await answerLogin(tui, secondary, bench.proxy.url("team"));
  await tui.waitFor(`Checking ${bench.proxy.url("team")}`);
  while (held.fired === 0) await Bun.sleep(20);
  tui.press("escape");
  await tui.waitUntilGone("Checking");
  release.resolve();
  await Bun.sleep(1_000);

  expect(await omp.readAgentFile(CONFIG)).toBe(before);
  expect(await omp.filesContaining(secondary)).toEqual([]);
  await tui.submit("/cpa url");
  await tui.waitFor(`Address: ${root}`);
  expect(tui.screen()).toContain("CLIProxyAPI is connected.");
});

scenario("C2", "a model list that cannot be saved is reported although OMP reports success", async (s) => {
  const bench = await s.use(startBench());
  const root = bench.proxy.url("main");
  const omp = await s.omp();
  // A directory of this name cannot be replaced by a file.
  await omp.writeAgentFile(`${SNAPSHOT}/file`, "");
  const report = `Connected to ${root}, but the model list was not updated. Run /cpa refresh.`;

  const outside = await ompLogin(omp, root, bench.keys.primary);
  expect(outside.exitCode).toBe(0);
  expect(outside.output).toMatch(wrapped(report));

  await using tui = await omp.tui();
  await answerLogin(tui, bench.keys.primary, root);
  await tui.waitFor(wrapped(report));
  await tui.waitFor("Successfully logged in");
});
