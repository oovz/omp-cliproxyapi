import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { say } from "./say.ts";

const PROVIDER_ID = "cliproxyapi";

// Not a mistake: some host requests never pass through this extension. An address that cannot exist
// keeps them from sending the key anywhere. Checked requests get the real address one by one.
const PLACEHOLDER_BASE_URL = "https://cliproxyapi.invalid/v1";

export const requiredMethods = ["registerCommand", "registerProvider"] as const;

export function register(pi: ExtensionAPI): void {
  pi.registerProvider(PROVIDER_ID, { baseUrl: PLACEHOLDER_BASE_URL, api: "openai-responses" });
  pi.registerCommand("cpa", {
    description: "Show the CLIProxyAPI connection",
    handler: async (_args, ctx) => say(ctx, "CLIProxyAPI is not connected.", "info"),
  });
}
