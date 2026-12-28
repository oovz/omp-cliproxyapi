import { Refusal } from "./refusal.ts";
import { currentSession } from "./sessions.ts";

/** Show a message in the main session, also for something that happened in a subagent. */
export function notify(message: string): void {
  const session = currentSession();
  if (session?.hasUI) session.ui.notify(message, "warning");
}

/**
 * Show why nothing was sent, then throw the result. The error alone is not enough: when a fallback model
 * takes over, OMP continues and the user would never learn why.
 */
export function announced(error: unknown): unknown {
  if (error instanceof Refusal) notify(error.message);
  return error;
}
