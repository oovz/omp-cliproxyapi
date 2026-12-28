import type { Candidate, OmpProfile } from "../drivers/index.ts";
import type { ProbeCall, ProbeConnection } from "./index.ts";

export const PROBE: Candidate = { kind: "directory", path: import.meta.dir };

/** Sign the probe in. Its provider and models then work like those of the extension. */
export async function connectProbe(omp: OmpProfile, connection: ProbeConnection): Promise<void> {
  await omp.writeAgentFile("probe.json", JSON.stringify(connection));
  const { exitCode, stderr } = await omp.run(["login", "cliproxyapi"]);
  if (exitCode !== 0) throw new Error(`Signing the probe in failed: ${stderr}`);
}

/** What the hooks of the probe have received so far. */
export async function probeCalls(omp: OmpProfile): Promise<ProbeCall[]> {
  const lines = (await omp.readAgentFile("probe.jsonl")) ?? "";
  return lines
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}
