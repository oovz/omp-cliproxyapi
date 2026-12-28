import type { Protocol } from "./protocol.ts";

export const chat: Protocol = {
  api: "openai-completions",
  thinking: { mode: "effort", levels: ["minimal", "low", "medium", "high", "xhigh", "max"] },
  requiresMaxTokens: false,
  // Without a stated format OMP sends several extra requests to find it out.
  compat: () => ({ thinkingFormat: "openai" }),
};
