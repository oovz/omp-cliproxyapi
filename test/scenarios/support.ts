import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { Bench } from "../bench/index.ts";
import type { OmpProfile, RpcFrame } from "../drivers/index.ts";

/** Files of the extension in the agent directory. */
export const CONFIG = "omp-cliproxyapi.json";
export const SNAPSHOT = "omp-cliproxyapi-catalog.json";

/** Matches a text that the terminal may have wrapped anywhere. Spaces and line breaks do not count. */
export const wrapped = (text: string): RegExp =>
  new RegExp([...text.replace(/\s/g, "")].map((character) => RegExp.escape(character)).join("\\s*"));

/** Answer the questions of `omp login cliproxyapi`, which shows what is typed. */
export async function ompLogin(
  omp: OmpProfile,
  address: string,
  key: string,
  env?: Record<string, string>,
): Promise<{ exitCode: number; output: string }> {
  const terminal = omp.login("cliproxyapi", { env });
  await terminal.answer("CLIProxyAPI address", address);
  await terminal.answer(wrapped("use /login inside OMP to hide it):"), key);
  return { exitCode: await terminal.exited, output: terminal.history() };
}

/** Prepare a profile that is signed in, for scenarios about something else. */
export async function signIn(omp: OmpProfile, bench: Bench, port = "main"): Promise<void> {
  const { exitCode, output } = await ompLogin(omp, bench.proxy.url(port), bench.keys.primary);
  if (exitCode !== 0)
    throw new Error(`Signing in failed:\n${output.replaceAll(bench.keys.primary, "<key>")}`);
}

/**
 * An extension that used the same provider ID before. It stored the real address and, as its login, either a
 * key or what an OAuth sign-in returns.
 */
export const oldExtension = (options: {
  address: string;
  login: string | { access: string; refresh: string; expires: number };
  api: string;
  model: { id: string; name: string };
}) => `
  export default (pi) => pi.registerProvider("cliproxyapi", {
    baseUrl: ${JSON.stringify(options.address)},
    api: ${JSON.stringify(options.api)},
    oauth: { name: "Old", login: async () => (${JSON.stringify(options.login)}) },
    fetchDynamicModels: async () => [{
      ...${JSON.stringify(options.model)}, reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192,
    }],
  });`;

/** Logins of the provider that OMP would use, as OMP stores them. OMP keeps replaced ones, marked as disabled. */
export function activeLogins(omp: OmpProfile): Record<string, unknown>[] {
  const db = new Database(join(omp.agentDir, "agent.db"), { readonly: true });
  try {
    const query =
      "SELECT data FROM auth_credentials WHERE provider = 'cliproxyapi' AND disabled_cause IS NULL";
    return (db.query(query).all() as { data: string }[]).map(({ data }) => JSON.parse(data));
  } finally {
    db.close();
  }
}

/** What the user was told while OMP wrote these frames. */
export const notices = (frames: RpcFrame[]): string[] =>
  frames.filter(({ method }) => method === "notify").map(({ message }) => String(message));
