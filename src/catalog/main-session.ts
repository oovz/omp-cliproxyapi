import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { requireConnection } from "../connection/current.ts";
import { PROVIDER_ID } from "../identity.ts";
import { notify } from "../notices.ts";
import { explain } from "../refusal.ts";
import { hostListMatches } from "./host-list.ts";
import { readSnapshot } from "./snapshot.ts";

/**
 * Keep the models of the main session usable. Subagents take over its list.
 * Refreshes before `session_start` have already landed and are not announced again, so the start looks at
 * the lists themselves, not at the state of OMP's discovery.
 */
export function watchModels(pi: ExtensionAPI): void {
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    const checked = checkAtStart(ctx);
    // The terminal accepts no input until this handler ends, and the service can take seconds to answer.
    // Everywhere else the first message is already waiting, and it needs the list.
    if (ctx.mode !== "tui") await checked;
  });
}

/** Never throws. Says why a saved key is not used, because OMP then only reports that there are no models. */
async function checkAtStart({ modelRegistry }: ExtensionContext): Promise<void> {
  try {
    const key = await modelRegistry.authStorage.keys.peek(PROVIDER_ID);
    if (!key) return;
    const { digest, mode } = requireConnection(key);
    const snapshot = readSnapshot(digest);
    if (snapshot?.mode === mode && hostListMatches(modelRegistry, snapshot.rows)) return;
    // Joins a refresh that OMP has already started for the same connection.
    await modelRegistry.refreshDiscoverableProviders([PROVIDER_ID], "online");
  } catch (error) {
    notify(explain(error));
  }
}
