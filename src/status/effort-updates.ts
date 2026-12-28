import type { Model } from "@oh-my-pi/pi-ai/types";
import { statusText } from "../text/status.ts";
import { optimization } from "./optimization.ts";

const { label, on, off, noLevels, otherProtocol } = statusText.effortUpdates;

/** OMP inserts the updates itself and looks only at its own model, which the user's `modelOverrides` can change. */
export const effortUpdatesStatus = optimization(label, (model) => {
  if (model.api !== "openai-responses") return otherProtocol;
  if (!model.reasoning) return noLevels;
  return (model as Model<"openai-responses">).compat.supportsConfigurationUpdate ? on : off;
});
