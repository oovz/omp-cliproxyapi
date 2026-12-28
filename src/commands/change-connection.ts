import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { refreshModels } from "../catalog/main-session.ts";
import { connect, describeConnected } from "../connection/connect.ts";
import { parseKey } from "../connection/key.ts";
import type { Config } from "../profile/config.ts";
import { connectionText } from "../text/connection.ts";
import { say } from "./say.ts";

interface Change {
  /** Result of `beginConnecting`. */
  from: Config;
  /** Result of `addressCandidates`. */
  candidates: string[];
  /** Result of `savedKey`, if the user may keep that key. */
  saved?: string;
}

/** Ask for what is still missing, then change the connection and say how it went. */
export async function changeConnection(
  ctx: ExtensionCommandContext,
  { from, candidates, saved }: Change,
): Promise<void> {
  const { ui, modelRegistry } = ctx;
  // Everything that is tried lies below this address, so it is the one to show before a key is sent.
  const address = candidates.at(-1) ?? from.baseUrl;

  let keepsKey = false;
  if (saved !== undefined) {
    const { keyChoice, newKey, keepKey } = connectionText;
    // The harmless answer comes first, because Enter alone selects it.
    const choice = await ui.select(keyChoice(address), [newKey, keepKey]);
    if (choice === undefined) return say(ctx, connectionText.cancelled, "info");
    keepsKey = choice === keepKey;
  }
  const entered = keepsKey
    ? saved
    : await ui.input(connectionText.keyPrompt(address), undefined, { secret: true });
  // Also the answer of an interface that cannot hide what is typed.
  if (entered === undefined) return say(ctx, connectionText.cancelled, "info");
  const key = parseKey(entered);

  say(ctx, connectionText.checking(address), "info");
  const { connection } = await connect({
    ...{ from, candidates, key, keepsKey, storage: modelRegistry.authStorage },
    // Lets the refresh below use the list that confirmed the connection. Its result is shown here.
    report() {},
  });
  const result = await refreshModels(ctx);
  say(ctx, describeConnected(connection.root, result), "error" in result ? "warning" : "info");
}
