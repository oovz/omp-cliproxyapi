import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { $envExact } from "@oh-my-pi/pi-utils";
import { PROVIDER_ID } from "../identity.ts";
import { bindingMatches } from "../profile/binding.ts";
import { type Config, readConfig } from "../profile/config.ts";
import { Refusal } from "../refusal.ts";
import { currentSession } from "../sessions.ts";
import { connectionText } from "../text/connection.ts";

/** How models get their protocol: all the same, or by the owner that CLIProxyAPI reports. */
export type RoutingMode = "default" | "family";

/** A key that was verified together with this service root. */
export interface Connection {
  root: string;
  /** Changes with every new sign-in, so equal digests mean the same connection. */
  digest: string;
  mode: RoutingMode;
}

export type AuthStorage = ExtensionContext["modelRegistry"]["authStorage"];

export const routingMode = (config: Config): RoutingMode =>
  config.routeByModelFamily ? "family" : "default";

/**
 * The connection that `key` belongs to, read again from the profile on every call. Throws a Refusal for any
 * key that was not verified with the current address, wherever it comes from.
 */
export function requireConnection(
  key: string | undefined,
  config = readConfig(),
  storage?: AuthStorage,
): Connection {
  if (!key) throw new Refusal(connectionText.notConnected);
  const { baseUrl: root, binding } = config;
  if (!binding || !bindingMatches(binding, root, key)) {
    storage ??= currentSession()?.modelRegistry.authStorage;
    throw new Refusal((storage && keyObstacle(storage)) ?? connectionText.unconfirmed);
  }
  return { root, digest: binding.digest, mode: routingMode(config) };
}

/** The same, but undefined instead of a Refusal, for places where a missing connection is no error. */
export function usableConnection(key: string | undefined): Connection | undefined {
  try {
    return requireConnection(key);
  } catch (error) {
    if (error instanceof Refusal) return undefined;
    throw error;
  }
}

/** Why OMP does not offer the saved key, if it has one but offers another text in its place. */
export function keyObstacle(storage: AuthStorage): string | undefined {
  if (usesRuntimeKey(storage)) return connectionText.runtimeKey;
  // Confirming the key again would not help: OMP replaces it by the value of the variable every time.
  const saved = storage.credentials.get(PROVIDER_ID);
  return saved?.type === "api_key" && $envExact(saved.key) ? connectionText.savedKeyVariable : undefined;
}

/**
 * The saved key, if it can also be used with another address. Undefined if there is none, if OMP would send
 * something else in its place, or if there are other logins that OMP could pick instead.
 */
export async function savedKey(storage: AuthStorage): Promise<string | undefined> {
  // This first, because it also takes over what other processes have saved.
  const offered = await storage.keys.peek(PROVIDER_ID);
  const [login, ...others] = storage.credentials.list(PROVIDER_ID);
  if (others.length > 0 || login?.credential.type !== "api_key") return undefined;
  return login.credential.key === offered ? offered : undefined;
}

/** Whether `--api-key` is in use. It outranks every saved key. */
export const usesRuntimeKey = (storage: AuthStorage) => storage.keys.source(PROVIDER_ID)?.kind === "runtime";
