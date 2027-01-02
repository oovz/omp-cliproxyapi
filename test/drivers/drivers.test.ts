import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { temporaryDirectory, writePlugin } from "./fixtures.ts";
import { toolEnvironment } from "./process.ts";
import { OmpProfile } from "./profile.ts";
import { TerminalSession } from "./terminal.ts";

// Every driver against the released OMP binary. The model server and the plugin are stand-ins, so a
// failure here is a failure of the drivers and not of the extension.
const TIMEOUT = 120_000;
const SECRET = "sk-fixture-4f9a1c7e";

/** Asks for a hidden and a visible value, makes requests, and offers a login. */
const PROBE_PLUGIN = `
  import { getAgentDir } from "@oh-my-pi/pi-coding-agent";
  import { UserSecretStore } from "@oh-my-pi/pi-coding-agent/secrets/store";
  export default (pi) => {
    pi.registerCommand("ask", { handler: async (args, ctx) => {
      if (!ctx.hasUI) throw new Error("ask needs an interface");
      const value = await ctx.ui.input("Your value", undefined, { secret: args === "hidden" });
      ctx.ui.notify("received " + (value?.length ?? "nothing"), "info");
    } });
    pi.registerCommand("fetch", { handler: async (url, ctx) => {
      const outcome = await fetch(url).then((r) => "status " + r.status, () => "refused");
      ctx.ui.notify("fetch " + outcome, "info");
    } });
    pi.registerCommand("where", { handler: async (_args, ctx) => {
      // OMP seals pasted secrets with the user's shared key whenever it may touch that key.
      const { encrypted: sealed } = await UserSecretStore.open();
      const inherited = Object.keys(process.env).filter((name) => /KEY|TOKEN|SECRET/i.test(name));
      ctx.ui.notify(JSON.stringify({ agentDir: getAgentDir(), sealed, inherited }), "info");
    } });
    pi.registerProvider("probe", { baseUrl: "http://127.0.0.1:9", api: "openai-completions", oauth: {
      name: "Probe",
      login: async ({ onPrompt }) => {
        const address = await onPrompt({ message: "Probe address" });
        const key = await onPrompt({ message: "Probe key", secret: true });
        if (address !== "http://probe.test") throw new Error("unexpected address " + address);
        return key;
      },
    } });
  };`;

let plugin: Awaited<ReturnType<typeof temporaryDirectory>>;
let server: ReturnType<typeof Bun.serve>;
let requests = 0;

beforeAll(async () => {
  plugin = await temporaryDirectory();
  await writePlugin(plugin.path, "driver-probe", PROBE_PLUGIN);
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      if (request.method !== "POST") return new Response("ok");
      await request.text();
      requests++;
      const chunk = (delta: object, finish_reason: string | null) =>
        `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
      const body = `${chunk({ role: "assistant", content: "Hello from the fixture" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`;
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
  });
});

afterAll(async () => {
  await server.stop(true);
  await plugin[Symbol.asyncDispose]();
});

async function start(): Promise<{ omp: OmpProfile; model: string }> {
  const omp = await OmpProfile.create({ extension: { kind: "directory", path: plugin.path } });
  return { omp, model: await omp.addOtherModel({ baseUrl: `${server.url}v1` }) };
}

test(
  "TUI: a hidden field passes the masking check, a visible one fails it",
  async () => {
    const { omp } = await start();
    await using _profile = omp;
    await using tui = await omp.tui();

    await tui.submit("/ask hidden");
    await tui.waitFor("Your value");
    await tui.typeSecret(SECRET);
    tui.press("enter");
    await tui.waitFor(`received ${SECRET.length}`);

    const pasted = `${SECRET}-pasted`;
    await tui.submit("/ask hidden");
    await tui.waitFor("Your value");
    await tui.typeSecret(pasted, { paste: true });
    tui.press("enter");
    await tui.waitFor(`received ${pasted.length}`);
    expect(tui.everShown(SECRET)).toBe(false);

    await tui.submit("/ask");
    await tui.waitFor("Your value");
    const failure = await tui.typeSecret(SECRET).then(
      () => undefined,
      (error: Error) => error.message,
    );
    expect(failure).toContain("shows the typed secret");
    expect(failure).not.toContain(SECRET);
    expect(tui.everShown(SECRET)).toBe(true);
    tui.press("escape");
    await tui.waitFor("received nothing");

    expect(await tui.exit()).toBe(0);
  },
  TIMEOUT,
);

test("a failure message leaves out a visible secret that the terminal wrapped", async () => {
  // Nobody turns the echo of the terminal off, so it shows what is typed.
  const command = [process.execPath, "-e", "console.log('ready'); process.stdin.resume()"];
  await using terminal = new TerminalSession(command, { cwd: plugin.path, env: toolEnvironment(), cols: 10 });
  await terminal.waitFor("ready");
  const failure = await terminal.typeSecret(SECRET).catch((error: Error) => error.message);
  expect(failure).toContain("shows the typed secret");
  // The first part can be drawn alone. Once all of it is there, no message contains it.
  while (!terminal.everShown(SECRET)) await Bun.sleep(20);
  const later = await terminal.waitFor("never shown", { timeout: 1 }).catch((error: Error) => error.message);
  expect(later).toContain("<secret>");
  expect(later.replace(/\s/g, "")).not.toContain(SECRET);
});

test(
  "TUI, RPC and print: each completes a conversation",
  async () => {
    const { omp, model } = await start();
    await using _profile = omp;
    const before = requests;

    await using tui = await omp.tui({ args: ["--model", model] });
    await tui.submit("Say hello");
    await tui.waitFor("Hello from the fixture");

    await using rpc = await omp.rpc({ args: ["--model", model] });
    const turn = await rpc.prompt("Say hello");
    expect({ status: turn.status, text: turn.text }).toEqual({
      status: "completed",
      text: "Hello from the fixture",
    });
    expect((await rpc.close()).exitCode).toBe(0);

    const printed = await omp.print("Say hello", { args: ["--model", model] });
    expect(printed).toMatchObject({ exitCode: 0, stdout: "Hello from the fixture\n" });

    expect(requests - before).toBe(3);
  },
  TIMEOUT,
);

test(
  "RPC: dialogs can be answered, and a headless session reports extension errors",
  async () => {
    const { omp } = await start();
    await using _profile = omp;

    await using rpc = await omp.rpc();
    rpc.onDialog("Your value", { value: "four" });
    const answered = await rpc.prompt("/ask");
    expect(answered.status).toBe("local");
    expect(answered.frames).toContainEqual(
      expect.objectContaining({ method: "notify", message: "received 4" }),
    );

    await using headless = await omp.rpc({ ui: false });
    const { frames } = await headless.prompt("/ask");
    expect(frames).toContainEqual(
      expect.objectContaining({ type: "extension_error", error: "ask needs an interface" }),
    );
  },
  TIMEOUT,
);

test(
  "omp login: questions are answered in a terminal, which shows the key, and the login is stored unencrypted",
  async () => {
    const { omp } = await start();
    await using _profile = omp;
    await using login = omp.login("probe");
    await login.answer("Probe address", "http://probe.test");
    await login.waitFor("Probe key");
    // The masking check has to notice an echoing terminal as well.
    await expect(login.typeSecret(SECRET)).rejects.toThrow("shows the typed secret");
    await login.waitFor(SECRET);
    login.press("enter");
    await login.waitFor("Logged in to probe");
    expect(await login.exited).toBe(0);

    // Plain text in this profile's database shows that the shared encryption key was not involved.
    expect(await omp.filesContaining(SECRET)).toContainEqual(
      expect.stringMatching(/^home\/\.omp\/agent\/agent\.db/),
    );
  },
  TIMEOUT,
);

test(
  "two sessions of one profile run at the same time",
  async () => {
    const { omp, model } = await start();
    await using _profile = omp;
    const [tui, rpc] = await Promise.all([
      omp.tui({ args: ["--model", model] }),
      omp.rpc({ args: ["--model", model] }),
    ]);
    expect(tui.pid).not.toBe(rpc.pid);
    await Promise.all([
      tui.submit("Say hello").then(() => tui.waitFor("Hello from the fixture")),
      rpc.prompt("Say hello").then((turn) => expect(turn.text).toBe("Hello from the fixture")),
    ]);
    // Both are still alive, so the replies came from two running processes.
    for (const { pid } of [tui, rpc]) expect(() => process.kill(pid, 0)).not.toThrow();
  },
  TIMEOUT,
);

test(
  "a profile is isolated from the user and the network, and leaves nothing behind",
  async () => {
    process.env.FIXTURE_API_KEY = "must-not-reach-omp";
    const { omp } = await start();
    {
      await using _profile = omp;
      await using rpc = await omp.rpc();
      const notice = async (command: string) =>
        (await rpc.prompt(command)).frames.find((frame) => frame.method === "notify")?.message as string;

      expect(JSON.parse(await notice("/where"))).toEqual({
        agentDir: join(omp.root, "home/.omp/agent"),
        sealed: false,
        inherited: [],
      });
      expect(await notice(`/fetch ${server.url}`)).toBe("fetch status 200");
      expect(await notice("/fetch http://example.com/")).toBe("fetch refused");
      expect(await notice("/fetch https://example.com/")).toBe("fetch refused");
    }
    delete process.env.FIXTURE_API_KEY;
    expect(existsSync(omp.root)).toBe(false);
  },
  TIMEOUT,
);
