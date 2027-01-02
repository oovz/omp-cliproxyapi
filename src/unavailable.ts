import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { say } from "./commands/say.ts";
import { hostText } from "./text/host.ts";

/** Register only `/cpa`, which says why CLIProxyAPI is unavailable, and say it once at the start as well. */
export function registerUnavailable(pi: ExtensionAPI, message: string): void {
  if (typeof pi.registerCommand === "function")
    pi.registerCommand("cpa", {
      description: hostText.unavailableCommand,
      handler: async (_args, ctx) => say(ctx, message, "error"),
    });
  if (typeof pi.on === "function")
    pi.on("session_start", (_event, ctx) => {
      if (ctx.hasUI) ctx.ui.notify(message, "warning");
    });
}
