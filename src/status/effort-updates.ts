import type { Model } from "@oh-my-pi/pi-ai/types";
import { statusText } from "../text/status.ts";
import { optimization } from "./optimization.ts";

const { label, on, off, noLevels, otherProtocol, noCache, unknown } = statusText.effortUpdates;

/** OMP needs both model support and a routing session, which disabling the prompt cache removes. */
export const effortUpdatesStatus = optimization(label, ({ model, cache }) => {
  if (model.api !== "openai-responses") return otherProtocol;
  if (!model.reasoning) return noLevels;
  if (!(model as Model<"openai-responses">).compat.supportsConfigurationUpdate) return off;
  return cache === undefined ? unknown : cache ? on : noCache;
});
