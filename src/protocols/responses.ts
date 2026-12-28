import type { Protocol } from "./protocol.ts";

export const responses: Protocol = {
  api: "openai-responses",
  thinking: { mode: "effort", levels: ["minimal", "low", "medium", "high", "xhigh", "max"] },
  requiresMaxTokens: false,
  // Explicit in both directions, because OMP otherwise decides by the name of the model.
  compat: (model) => ({
    supportsConfigurationUpdate: model.supports_reasoning_effort_updates === true,
  }),
};
