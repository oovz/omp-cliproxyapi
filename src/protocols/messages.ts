import type { Protocol } from "./protocol.ts";

export const messages: Protocol = {
  api: "anthropic-messages",
  owners: [],
  thinking: { mode: "anthropic-adaptive", levels: ["low", "medium", "high", "xhigh", "max"] },
  requiresMaxTokens: true,
  // Without this, "off" reaches CLIProxyAPI as the level "low". A model without levels gets no control field.
  compat: (_model, reasoning) => (reasoning ? { disabledThinking: "disabled" } : undefined),
};
