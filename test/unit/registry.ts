import { afterEach, expect } from "bun:test";
import { join } from "node:path";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { discoverAuthStorage, getAgentDir } from "@oh-my-pi/pi-coding-agent";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { refreshModels } from "../../src/catalog/main-session.ts";
import { beginConnecting, connect } from "../../src/connection/connect.ts";
import { registerProvider } from "../../src/provider/index.ts";
import { KEY, serve } from "./support.ts";

export const list = (models: Record<string, object>) =>
  Response.json({
    models: Object.entries(models).map(([slug, row]) => ({ slug, visibility: "list", ...row })),
  });

/**
 * OMP's own model registry and credential store, for the tests of a file. Call it before `useEmptyProfile`, so
 * that nothing is open any more when the files are deleted.
 */
export function useRegistry() {
  const stack: (() => unknown)[] = [];
  afterEach(async () => {
    for (const undo of stack.splice(0).toReversed()) await undo();
  });

  /** CLIProxyAPI with one model `a`, a profile that is signed in to it, and OMP's registry with its list. */
  async function connected() {
    const cpa = {
      answer: (_path: string): Response | Promise<Response> => list({ a: {} }),
      requests: 0,
    };
    const server = serve((path) => {
      cpa.requests += 1;
      return cpa.answer(path);
    });
    stack.push(() => server[Symbol.asyncDispose]());
    const storage = await discoverAuthStorage();
    stack.push(() => storage.close());
    const from = beginConnecting(storage);
    await connect({ from, candidates: [server.url], key: KEY, storage });
    const modelRegistry = new ModelRegistry(storage, join(getAgentDir(), "models.yml"));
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

  return { connected, atEnd: (undo: () => unknown) => stack.push(undo) };
}
