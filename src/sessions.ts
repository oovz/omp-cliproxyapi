import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { processState } from "./process-state.ts";

/** Main sessions of this process, oldest first. `omp login` has none. */
const sessions = processState("sessions", () => new Set<ExtensionContext>());

/** Subagents are left out: they have no interface, and they use the credentials of the main session. */
export function trackSession(pi: ExtensionAPI): void {
  let own: ExtensionContext | undefined;
  const forget = () => {
    if (own) sessions.delete(own);
  };
  pi.on("session_start", (_event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    forget();
    own = ctx;
    sessions.add(ctx);
  });
  pi.on("session_shutdown", forget);
}

/** The newest main session. Host callbacks without a context of their own use it. */
export function currentSession(): ExtensionContext | undefined {
  return [...sessions].at(-1);
}
