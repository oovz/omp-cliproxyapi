import type { Protocol } from "./protocol.ts";

export const gemini: Protocol = {
  api: "google-generative-ai",
  owners: [],
  thinking: {
    mode: "google-level",
    levels: ["minimal", "low", "medium", "high", "xhigh"],
    suppressWhenOff: true,
  },
  requiresMaxTokens: false,
  compat: () => undefined,
};
