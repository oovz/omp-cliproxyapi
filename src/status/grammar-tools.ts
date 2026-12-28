import { readSnapshot, type SnapshotRow } from "../catalog/snapshot.ts";
import { readConfig } from "../profile/config.ts";
import { Refusal } from "../refusal.ts";
import { statusText } from "../text/status.ts";
import { optimization } from "./optimization.ts";

const { label, on, off, unknown, otherProtocol } = statusText.grammarTools;

/** Decided by the saved model list, as it is for every request. OMP's own model says nothing about it. */
export const grammarToolsStatus = optimization(label, ({ id, api }) => {
  if (api !== "openai-responses") return otherProtocol;
  const row = savedRow(id);
  if (!row) return unknown;
  return row.grammarTools ? on : off;
});

function savedRow(id: string): SnapshotRow | undefined {
  try {
    const { binding } = readConfig();
    const rows = binding && readSnapshot(binding.digest)?.rows;
    return rows && Object.hasOwn(rows, id) ? rows[id] : undefined;
  } catch (error) {
    // The status of the connection says what is wrong with the settings.
    if (error instanceof Refusal) return undefined;
    throw error;
  }
}
