import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { lastFailure } from "../catalog/refresh.ts";
import { readSnapshot, type Snapshot } from "../catalog/snapshot.ts";
import { type Connection, requireConnection } from "../connection/current.ts";
import { PROVIDER_ID } from "../identity.ts";
import { type Config, readConfig } from "../profile/config.ts";
import { Refusal } from "../refusal.ts";
import { connectionText } from "../text/connection.ts";

export interface Profile {
  config?: Config;
  connection?: Connection;
  problem?: string;
  snapshot?: Snapshot;
  failure?: unknown;
}

/** Resolve the offered key first, then inspect the settings and list together, without another await. */
export async function inspectProfile({
  modelRegistry: { authStorage },
}: Pick<ExtensionContext, "modelRegistry">): Promise<Profile> {
  const key = await authStorage.keys.peek(PROVIDER_ID);
  let config: Config | undefined;
  try {
    config = readConfig();
    const connection = requireConnection(key, config, authStorage);
    return {
      config,
      connection,
      snapshot: readSnapshot(connection.digest),
      failure: lastFailure(connection),
    };
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    return { config, problem: error.notice };
  }
}

export function connectionStatus({ config, problem }: Profile): string[] {
  return [
    problem ?? connectionText.stateConnected,
    ...(config ? [connectionText.address(config.baseUrl)] : []),
  ];
}
