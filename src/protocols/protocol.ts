import type { ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import type { CatalogModel } from "../catalog/request.ts";

export type Level = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** Everything the extension knows about one client protocol. Each protocol has its own file. */
export interface Protocol {
  api: "openai-responses" | "openai-completions" | "anthropic-messages" | "google-generative-ai";
  thinking: {
    /** How OMP writes the level into the request. */
    mode: NonNullable<ProviderModelConfig["thinking"]>["mode"];
    /** Levels that OMP can send with this protocol, weakest first. */
    levels: readonly Level[];
    /** Send "off" as a value of its own. Without it OMP leaves the field out and the model may still think. */
    suppressWhenOff?: boolean;
  };
  /** Every request must name an output limit, even if CLIProxyAPI announces none. */
  requiresMaxTokens: boolean;
  /** Protocol details for OMP. `reasoning` tells whether the model has any usable level. */
  compat(model: CatalogModel, reasoning: boolean): ProviderModelConfig["compat"];
}
