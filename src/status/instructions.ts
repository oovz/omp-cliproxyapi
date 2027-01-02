import type { Model } from "@oh-my-pi/pi-ai/types";
import { statusText } from "../text/status.ts";
import { optimization } from "./optimization.ts";

const { label, developer, field, otherProtocol } = statusText.instructions;

/** OMP decides this by the name of the model and the user's `modelOverrides`. */
export const instructionsStatus = optimization(label, ({ model }) => {
  if (model.api !== "openai-responses") return otherProtocol;
  const { uncachedInstructions, supportsDeveloperRole } = (model as Model<"openai-responses">).compat;
  // The condition of OMP's adapter.
  return uncachedInstructions || (model.reasoning && supportsDeveloperRole) ? developer : field;
});
