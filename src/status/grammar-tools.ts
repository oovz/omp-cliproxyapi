import { statusText } from "../text/status.ts";
import { optimization } from "./optimization.ts";

const { label, on, off, unknown, otherProtocol } = statusText.grammarTools;

export const grammarToolsStatus = optimization(label, ({ model, route }) => {
  if (model.api !== "openai-responses") return otherProtocol;
  if (!route?.row) return unknown;
  return route.row.grammarTools ? on : off;
});
