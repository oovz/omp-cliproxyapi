import type { Bench } from "../bench/index.ts";
import type { OmpProfile } from "../drivers/index.ts";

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
