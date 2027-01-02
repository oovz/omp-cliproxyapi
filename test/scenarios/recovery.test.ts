import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { type Bench, startBench } from "../bench/index.ts";
import { ENHANCED_CATALOG } from "../bench/proxy.ts";
import { temporaryDirectory, writePlugin } from "../drivers/fixtures.ts";
import type { OmpProfile, TuiSession } from "../drivers/index.ts";
import type { LaunchOptions } from "../drivers/profile.ts";
import { scenario } from "../runner/scenario.ts";
import {
  activeLogins,
  CONFIG,
  notices,
  oldExtension,
  ompLogin,
  SNAPSHOT,
  signIn,
  wrapped,
} from "./support.ts";

const MODEL = ["--model", "cliproxyapi/acme/coder"];
/** Time for anything OMP or the extension might still send after a start. */
const SETTLE_MS = 2_000;
/** What OMP adds to a prompt for the user's answer. It is only there while the question is open. */
const KEY_QUESTION = /API key for[\s\S]*to submit/;

/** Start OMP and talk. The connection cannot be used, and the user is told why before and after trying. */
async function expectStopped(omp: OmpProfile, bench: Bench, reason: string, launch: LaunchOptions = {}) {
  bench.reset();
  await using rpc = await omp.rpc({ ...launch, args: [...MODEL, ...(launch.args ?? [])] });
  await Bun.sleep(SETTLE_MS);
  const { status, error } = await rpc.prompt("Hello");
  expect(status).toBe("error");
  expect(error).toContain(reason);
  expect(bench.proxy.requests).toEqual([]);
  expect(notices(rpc.frames)).toEqual([expect.stringContaining(reason), expect.stringContaining(reason)]);
}

/** The same for a start in which OMP has no list and asks for one by itself. */
async function expectNothingAsked(omp: OmpProfile, bench: Bench, reason: string, env?: LaunchOptions["env"]) {
  await omp.forgetModels();
  bench.reset();
  await using tui = await omp.tui({ env });
  await tui.waitFor(wrapped(reason));
  await Bun.sleep(SETTLE_MS);
  expect(bench.proxy.requests).toEqual([]);
}

/** Start OMP and talk. Only `key` is used, and only at `port`. */
async function expectConnected(omp: OmpProfile, bench: Bench, { key = "primary", port = "main" } = {}) {
  bench.reset();
  await using rpc = await omp.rpc({ args: MODEL });
  expect(await rpc.prompt("Hello")).toMatchObject({ status: "completed", text: "OK" });
  expect(bench.proxy.requests.at(-1)).toMatchObject({
    method: "POST",
    path: expect.stringMatching(/\/v1\/responses$/),
  });
  for (const request of bench.proxy.requests) {
    expect(request).toMatchObject({ port, keys: { authorization: key }, client: { status: 200 } });
  }
}

const files = async (omp: OmpProfile) => [await omp.readAgentFile(CONFIG), await omp.readAgentFile(SNAPSHOT)];

async function login(tui: TuiSession, address: string, key: string) {
  await tui.submit("/login cliproxyapi");
  await tui.answer("CLIProxyAPI address", address);
  await tui.waitFor(KEY_QUESTION);
  await tui.typeSecret(key);
  tui.press("enter");
}

scenario("C7", "OMP cannot save the key", async (s) => {
  const bench = await s.use(startBench());
  const omp = await s.omp();
  await signIn(omp, bench);
  const before = await files(omp);
  const release = Promise.withResolvers<void>();
  const held = bench.proxy.inject({ port: "team", path: ENHANCED_CATALOG, delay: release.promise });
  {
    await using tui = await omp.tui({ args: MODEL });
    await login(tui, bench.proxy.url("team"), bench.keys.secondary);
    await tui.waitFor("Checking");
    while (held.fired === 0) await Bun.sleep(20);
    // Another program writes to OMP's credential store and does not finish.
    const db = new Database(join(omp.agentDir, "agent.db"));
    db.run("PRAGMA busy_timeout = 5000");
    db.run("BEGIN IMMEDIATE");
    release.resolve();
    try {
      await tui.waitFor(wrapped("The previous one is unchanged. database is locked"), { timeout: 60_000 });
    } finally {
      db.close();
    }
    expect(await files(omp)).toEqual(before);
    await tui.submit("Hello");
    await tui.waitFor("OK");
  }
  await expectConnected(omp, bench);
});

for (const way of ["omp login", "/cpa key", "/login"] as const) {
  scenario("C7", `OMP ended between the two steps of saving, then ${way}`, async (s) => {
    const bench = await s.use(startBench());
    const omp = await s.omp();
    await signIn(omp, bench);
    // Settings of a real second sign-in, whose key never arrived in the first profile.
    const other = await s.omp();
    const team = bench.proxy.url("team");
    await ompLogin(other, team, bench.keys.secondary);
    await omp.writeAgentFile(CONFIG, (await other.readAgentFile(CONFIG)) ?? "");
    const state = await files(omp);

    await expectStopped(omp, bench, "Run /login or /cpa key to confirm the connection.");
    expect(await files(omp)).toEqual(state);
    if (way !== "omp login") {
      await using tui = await omp.tui({ args: MODEL });
      if (way === "/login") {
        await login(tui, "", bench.keys.secondary);
        await tui.waitFor("Credentials saved to");
      } else {
        await tui.submit("/cpa key");
        await tui.waitFor(`API key for ${team}`);
        await tui.typeSecret(bench.keys.secondary);
        tui.press("enter");
      }
      await tui.waitFor(`Connected to ${team}. 2 models are available.`);
      await tui.submit("Hello");
      await tui.waitFor("OK");
      expect(bench.proxy.requests.filter(({ method }) => method === "POST")).toMatchObject([
        { port: "team", keys: { authorization: "secondary" } },
      ]);
      expect(activeLogins(omp)).toMatchObject([{ key: bench.keys.secondary }]);
    } else {
      await expectNothingAsked(omp, bench, "Run /login or /cpa key to confirm the connection.");
      expect(await files(omp)).toEqual(state);
      await ompLogin(omp, team, bench.keys.secondary);
    }
    await expectConnected(omp, bench, { key: "secondary", port: "team" });
  });
}

scenario("C8", "the address was edited", async (s) => {
  const bench = await s.use(startBench());
  const omp = await s.omp();
  await signIn(omp, bench);
  const settings = JSON.parse((await omp.readAgentFile(CONFIG)) ?? "");
  const edited = JSON.stringify({ ...settings, baseUrl: bench.proxy.url("team") });
  await omp.writeAgentFile(CONFIG, edited);
  await expectStopped(omp, bench, "Run /login or /cpa key to confirm the connection.");
  await expectNothingAsked(omp, bench, "Run /login or /cpa key to confirm the connection.");
  expect(await omp.readAgentFile(CONFIG)).toBe(edited);
  await ompLogin(omp, "", bench.keys.primary);
  await expectConnected(omp, bench, { port: "team" });
});

scenario("C8", "the settings are damaged", async (s) => {
  const bench = await s.use(startBench());
  const omp = await s.omp();
  await signIn(omp, bench);
  const damaged = (await omp.readAgentFile(CONFIG))?.slice(0, -20) ?? "";
  await omp.writeAgentFile(CONFIG, damaged);
  await expectStopped(omp, bench, "or delete it and run /login");
  await expectNothingAsked(omp, bench, "or delete it and run /login");
  const refused = await omp.run(["login", "cliproxyapi"]);
  expect(refused.exitCode).toBe(1);
  expect(await omp.readAgentFile(CONFIG)).toBe(damaged);
  expect(bench.proxy.requests).toEqual([]);
  await rm(join(omp.agentDir, CONFIG));
  await signIn(omp, bench);
  await expectConnected(omp, bench);
});

scenario("C8", "the settings are gone", async (s) => {
  const bench = await s.use(startBench());
  const omp = await s.omp();
  await signIn(omp, bench);
  await rm(join(omp.agentDir, CONFIG));
  await expectStopped(omp, bench, "Run /login or /cpa key to confirm the connection.");
  await expectNothingAsked(omp, bench, "Run /login or /cpa key to confirm the connection.");
  expect(await omp.readAgentFile(CONFIG)).toBeUndefined();
  await signIn(omp, bench);
  await expectConnected(omp, bench);
});

scenario("C8", "an environment variable has the key as its name", async (s) => {
  const bench = await s.use(startBench());
  const omp = await s.omp();
  await signIn(omp, bench);
  const state = await files(omp);
  const env = { [bench.keys.primary]: bench.keys.secondary };
  await expectStopped(omp, bench, "environment variable", { env });
  await expectNothingAsked(omp, bench, "environment variable", env);
  expect(await files(omp)).toEqual(state);
  await expectConnected(omp, bench);
});

scenario("C8", "another key is given with --api-key", async (s) => {
  const bench = await s.use(startBench());
  const omp = await s.omp();
  await signIn(omp, bench);
  const state = await files(omp);
  const args = ["--api-key", bench.keys.secondary];
  await expectStopped(omp, bench, "Restart OMP without that option", { args });
  {
    await using tui = await omp.tui({ args: [...MODEL, ...args] });
    await tui.submit("/login cliproxyapi");
    await tui.waitFor("Login failed");
    expect(tui.everShown("CLIProxyAPI address")).toBe(false);
  }
  expect(await files(omp)).toEqual(state);
  expect(activeLogins(omp)).toMatchObject([{ key: bench.keys.primary }]);
  expect(bench.proxy.requests).toEqual([]);
  await expectConnected(omp, bench);
});

for (const kind of ["key", "OAuth sign-in"] as const) {
  for (const way of ["/login", "omp login"] as const) {
    scenario("C9", `an old ${kind}, then ${way}`, async (s) => {
      const bench = await s.use(startBench());
      // CLIProxyAPI would accept the old one, so a request with it would not go unnoticed.
      const { primary, secondary } = bench.keys;
      const expires = Date.now() + 3_600_000;
      const old = await s.use(temporaryDirectory());
      const source = oldExtension({
        address: bench.proxy.url("team"),
        login: kind === "key" ? secondary : { access: secondary, refresh: "old-refresh-token", expires },
        api: "openai-responses",
        model: { id: "acme/coder", name: "Old model" },
      });
      await writePlugin(old.path, "old-extension", source);
      const omp = await s.omp({ extension: { kind: "directory", path: old.path } });
      expect((await omp.run(["login", "cliproxyapi"])).exitCode).toBe(0);
      await omp.run(["plugin", "uninstall", "old-extension"]);
      await omp.install();
      const before = activeLogins(omp);
      expect(before).toMatchObject([kind === "key" ? { key: secondary } : { access: secondary }]);

      await expectStopped(omp, bench, "Run /login or /cpa key to confirm the connection.");
      await expectNothingAsked(omp, bench, "Run /login or /cpa key to confirm the connection.");
      expect(activeLogins(omp)).toEqual(before);
      if (way === "/login") {
        await using tui = await omp.tui();
        await login(tui, bench.proxy.url("main"), primary);
        await tui.waitFor("Credentials saved to");
      } else await signIn(omp, bench);
      expect(bench.proxy.requests).toMatchObject([
        { method: "GET", port: "main", keys: { authorization: "primary" } },
      ]);
      expect(activeLogins(omp)).toMatchObject([{ key: primary }]);
      await expectConnected(omp, bench);
    });
  }
}

scenario("C13", async (s) => {
  const bench = await s.use(startBench());
  const root = bench.proxy.url("team");
  const omp = await s.omp({ settings: { "retry.modelFallback": false } });
  await omp.writeAgentFile(CONFIG, JSON.stringify({ routeByModelFamily: true }));
  await signIn(omp, bench, "team");
  await using tui = await omp.tui({ args: MODEL });
  await tui.submit("Hello");
  await tui.waitFor("OK");
  bench.reset();
  await tui.submit("/logout cliproxyapi");
  await tui.waitFor("log out account");
  tui.press("enter");
  await tui.waitFor("Successfully logged out");
  expect(activeLogins(omp)).toEqual([]);

  // OMP itself refuses, says what to do and leaves the message in its input field.
  tui.type("Hello again");
  await tui.waitFor("Hello again");
  tui.press("enter");
  await tui.waitFor(/No API key found for cliproxyapi\.\s+Use \/login/);
  await Bun.sleep(SETTLE_MS);
  expect(bench.proxy.requests).toEqual([]);
  tui.press("ctrl+u");
  await tui.waitUntilGone("Hello again");

  await tui.submit("/login cliproxyapi");
  await tui.waitFor(wrapped(`CLIProxyAPI address (press Enter for ${root})`));
  tui.press("enter");
  await tui.waitFor(KEY_QUESTION);
  await tui.typeSecret(bench.keys.primary);
  tui.press("enter");
  await tui.waitFor("Credentials saved to");
  const settings = JSON.parse((await omp.readAgentFile(CONFIG)) ?? "");
  expect(settings).toMatchObject({ baseUrl: root, routeByModelFamily: true });
  bench.reset();
  bench.upstreams.codex.enqueue({ text: "Welcome back" });
  await tui.submit("Hello again");
  await tui.waitFor("Welcome back");
  expect(bench.proxy.requests).toMatchObject([
    { method: "POST", port: "team", keys: { authorization: "primary" }, client: { status: 200 } },
  ]);
});
