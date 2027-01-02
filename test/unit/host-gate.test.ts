import { expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { activate } from "../../src/index.ts";
import { useEmptyProfile } from "./support.ts";

useEmptyProfile();

type Handler = (args: string, ctx: ExtensionCommandContext) => Promise<void> | void;

const SIGNED_OUT = {
  authStorage: { keys: { peek: async () => undefined } },
  onCatalogLanded: () => () => {},
};

/** Records what the extension registers with the host. */
class Host {
  readonly providers: string[] = [];
  readonly commands = new Map<string, Handler>();
  readonly handlers: { event: string; handler: (event: unknown, ctx: unknown) => unknown }[] = [];
  readonly api: ExtensionAPI;

  constructor(missing: (keyof ExtensionAPI)[] = []) {
    const api: Partial<Record<keyof ExtensionAPI, unknown>> = {
      registerProvider: (name: string) => this.providers.push(name),
      registerCommand: (name: string, { handler }: { handler: Handler }) => this.commands.set(name, handler),
      on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) =>
        this.handlers.push({ event, handler }),
      setModel: async () => false,
      getThinkingLevel: () => undefined,
    };
    for (const name of missing) delete api[name];
    this.api = api as ExtensionAPI;
  }

  async #emit(type: string, ctx: unknown): Promise<void> {
    for (const { event, handler } of this.handlers) if (event === type) await handler({ type }, ctx);
  }

  /** What the user is told when the session starts and then by `/cpa`. */
  async messages(): Promise<{ onStart: string[]; onCommand: string[] }> {
    const collect = async (run: (ctx: unknown) => unknown) => {
      const shown: string[] = [];
      await run({
        hasUI: true,
        agent: { kind: "main" },
        modelRegistry: SIGNED_OUT,
        isIdle: () => true,
        ui: { notify: (message: string) => shown.push(message) },
      });
      return shown;
    };
    const onStart = await collect((ctx) => this.#emit("session_start", ctx));
    const onCommand = await collect((ctx) => this.commands.get("cpa")?.("", ctx as ExtensionCommandContext));
    await this.#emit("session_shutdown", {});
    return { onStart, onCommand };
  }
}

const loadExtension = () => import("../../src/extension.ts");

test("an OMP older than 19.8.14 is told to upgrade and gets no provider", async () => {
  const host = new Host();
  let loaded = false;
  await activate(host.api, "19.8.13", () => {
    loaded = true;
    return loadExtension();
  });

  expect(loaded).toBe(false);
  expect(host.providers).toEqual([]);
  const { onStart, onCommand } = await host.messages();
  for (const [message] of [onStart, onCommand]) {
    expect(message).toContain("19.8.13");
    expect(message).toContain("19.8.14 or later");
  }
});

test.each(["19.8.14", "19.10.0", "20.0.0"])(
  "OMP %s with every interface gets the provider",
  async (version) => {
    const host = new Host();
    await activate(host.api, version, loadExtension);

    expect(host.providers).toEqual(["cliproxyapi"]);
    expect([...host.commands.keys()]).toEqual(["cpa"]);
    expect((await host.messages()).onStart).toEqual([]);
  },
);

test("an OMP whose modules no longer load is reported as unsupported and gets no provider", async () => {
  const host = new Host();
  await activate(host.api, "20.0.0", async () => {
    throw new SyntaxError("Export named 'streamOpenAIResponses' not found in module 'x'.");
  });

  expect(host.providers).toEqual([]);
  const { onStart, onCommand } = await host.messages();
  for (const [message] of [onStart, onCommand]) {
    expect(message).toContain("does not support OMP 20.0.0");
    expect(message).toContain("streamOpenAIResponses");
  }
});

test("an OMP without a required extension method is reported as unsupported and gets no provider", async () => {
  const host = new Host(["registerProvider"]);
  await activate(host.api, "20.0.0", loadExtension);

  expect(host.providers).toEqual([]);
  const { onCommand } = await host.messages();
  expect(onCommand[0]).toContain("does not support OMP 20.0.0");
  expect(onCommand[0]).toContain("registerProvider");
});

test.each(["registerCommand", "on"] as const)(
  "without %s the remaining interface explains the failure",
  async (missing) => {
    const host = new Host([missing]);
    await activate(host.api, "20.0.0", loadExtension);
    const { onStart, onCommand } = await host.messages();
    expect(host.providers).toEqual([]);
    expect(missing === "on" ? onCommand : onStart).toEqual([expect.stringContaining(missing)]);
  },
);

test("without an interface, the unsupported notice becomes an error that OMP can report", async () => {
  const host = new Host();
  await activate(host.api, "19.8.13", loadExtension);
  const headless = { hasUI: false } as ExtensionCommandContext;

  expect(async () => host.commands.get("cpa")?.("", headless)).toThrow("19.8.14 or later");
});
