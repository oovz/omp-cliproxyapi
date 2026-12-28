import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";

/**
 * Show the result of a command. Print mode and headless RPC silently drop notifications,
 * so there the message is thrown and OMP reports it as an error.
 */
export function say(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error"): void {
  if (!ctx.hasUI) throw new Error(message);
  ctx.ui.notify(message, type);
}
