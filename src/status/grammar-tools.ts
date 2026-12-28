import { currentSnapshot } from "../catalog/snapshot.ts";
import { statusText } from "../text/status.ts";
import { optimization } from "./optimization.ts";

const { label, on, off, unknown, otherProtocol } = statusText.grammarTools;

/** Decided by the saved model list, as it is for every request. OMP's own model says nothing about it. */
export const grammarToolsStatus = optimization(label, ({ api }, _ctx, id) => {
  if (api !== "openai-responses") return otherProtocol;
  const { rows = {} } = currentSnapshot() ?? {};
  const row = Object.hasOwn(rows, id) ? rows[id] : undefined;
  if (!row) return unknown;
  return row.grammarTools ? on : off;
});
