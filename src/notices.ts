import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { processState } from "./process-state.ts";
import { Refusal } from "./refusal.ts";
import { currentSession } from "./sessions.ts";

// Subagents and fallback models may report one refusal through many different extension instances.
const recent = processState("notices", () => new WeakMap<ExtensionContext, Map<string, number>>());
const BURST_MS = 1000;

/** Show a message in the main session, also for something that happened in a subagent. */
export function notify(message: string): void {
  const session = currentSession();
  if (!session?.hasUI) return;
  let shown = recent.get(session);
  if (!shown) {
    shown = new Map();
    recent.set(session, shown);
  }
  const now = Date.now();
  for (const [text, until] of shown) if (until <= now) shown.delete(text);
  const duplicate = shown.has(message);
  shown.set(message, now + BURST_MS);
  if (!duplicate) session.ui.notify(message, "warning");
}

/**
 * Show why nothing was sent, then throw the result. The error alone is not enough: when a fallback model
 * takes over, OMP continues and the user would never learn why.
 */
export function announced(error: unknown): unknown {
  if (error instanceof Refusal) notify(error.notice);
  return error;
}
