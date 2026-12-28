import { usesRuntimeKey } from "../connection/current.ts";
import { PROVIDER_ID } from "../identity.ts";
import { bindingMatches } from "../profile/binding.ts";
import { readConfig } from "../profile/config.ts";
import { Refusal } from "../refusal.ts";
import { connectionText } from "../text/connection.ts";
import type { StatusItem } from "./index.ts";

export const connectionStatus: StatusItem = async (ctx) => {
  const storage = ctx.modelRegistry.authStorage;
  try {
    const { baseUrl, binding } = readConfig();
    const address = connectionText.address(baseUrl);
    const key = await storage.keys.peek(PROVIDER_ID);
    if (!key) return [connectionText.notConnected, address];
    if (binding && bindingMatches(binding, baseUrl, key)) return [connectionText.stateConnected, address];
    return [usesRuntimeKey(storage) ? connectionText.runtimeKey : connectionText.stateUnconfirmed, address];
  } catch (error) {
    if (error instanceof Refusal) return [error.message];
    throw error;
  }
};
