import { afterEach, beforeEach } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-coding-agent";
import type { AuthStorage } from "../../src/connection/current.ts";
import { trackSession } from "../../src/sessions.ts";

/** Start every test of a file with an empty OMP profile. */
export function useEmptyProfile() {
  const directory = getAgentDir();
  if (!directory.includes("omp-cpa-unit-"))
    throw new Error(`Refusing to test in the real profile ${directory}`);
  const clear = () => {
    for (const name of readdirSync(directory))
      rmSync(join(directory, name), { recursive: true, force: true });
  };
  beforeEach(clear);
  afterEach(clear);
  return {
    path: (name: string) => join(directory, name),
    write: (name: string, content: unknown) =>
      writeFileSync(join(directory, name), typeof content === "string" ? content : JSON.stringify(content)),
    read: (name: string) =>
      existsSync(join(directory, name)) ? readFileSync(join(directory, name), "utf8") : undefined,
    json: (name: string) => JSON.parse(readFileSync(join(directory, name), "utf8")),
  };
}

export const CONFIG = "omp-cliproxyapi.json";
export const SNAPSHOT = "omp-cliproxyapi-catalog.json";
export const KEY = "sk-unit-1b2c3d4e5f";
export const OTHER_KEY = "sk-unit-aaaabbbbcccc";

/** The part of OMP's credential store that saving a connection uses. */
export function fakeStorage(
  options: { runtimeKey?: boolean; failure?: Error; onSave?: (key: string) => unknown } = {},
) {
  const saved: unknown[] = [];
  const storage = {
    keys: { source: () => (options.runtimeKey ? { kind: "runtime", concrete: true } : undefined) },
    credentials: {
      get: () => undefined,
      set: async (provider: string, credential: { key: string }) => {
        await options.onSave?.(credential.key);
        if (options.failure) throw options.failure;
        saved.push({ provider, ...credential });
      },
    },
  };
  return { storage: storage as unknown as AuthStorage, saved };
}

type Reply = Response | Promise<Response>;

/** A stand-in for CLIProxyAPI on loopback. */
export function serve(reply: (path: string, request: Request) => Reply) {
  const requests: { path: string; key: string | null }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname, search } = new URL(request.url);
      const path = pathname + search;
      requests.push({ path, key: request.headers.get("authorization") });
      return reply(path, request);
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    [Symbol.asyncDispose]: () => server.stop(true),
  };
}

export const catalog = (...ids: string[]) =>
  Response.json({ models: ids.map((slug) => ({ slug, display_name: slug, visibility: "list" })) });

/** A main session with an interface, for every test of a file. Collects what the user would be told. */
export function useSession(authStorage = fakeStorage().storage) {
  const notices: string[] = [];
  let shutdown = () => {};
  beforeEach(() => {
    notices.length = 0;
    const handlers: Record<string, (event: object, ctx: object) => void> = {};
    trackSession({ on: (name: string, handler: () => void) => (handlers[name] = handler) } as never);
    const ctx = {
      agent: { kind: "main" },
      hasUI: true,
      ui: { notify: (message: string) => notices.push(message) },
      modelRegistry: { authStorage },
    };
    handlers.session_start?.({}, ctx);
    shutdown = () => handlers.session_shutdown?.({}, ctx);
  });
  afterEach(() => shutdown());
  return { notices };
}
