import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { watchModels } from "./catalog/main-session.ts";
import { registerCommands } from "./commands/index.ts";
import { providerConflict } from "./profile/models-file.ts";
import { registerProvider } from "./provider/index.ts";
import { trackSession } from "./sessions.ts";
import { registerUnavailable } from "./unavailable.ts";

export const requiredMethods = [
  "on",
  "registerCommand",
  "registerProvider",
  "setModel",
  "getThinkingLevel",
] as const;

export function register(pi: ExtensionAPI): void {
  const conflict = providerConflict();
  if (conflict) {
    registerUnavailable(pi, conflict);
    return;
  }
  trackSession(pi);
  watchModels(pi);
  registerProvider(pi);
  registerCommands(pi);
}
