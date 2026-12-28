import { type Connection, requireConnection, routingMode } from "../connection/current.ts";
import { sameConnection } from "../http/guarded-fetch.ts";
import { processState } from "../process-state.ts";
import { readConfig } from "../profile/config.ts";
import { withProfileLock } from "../profile/files.ts";
import { Refusal } from "../refusal.ts";
import { catalogText } from "../text/catalog.ts";
import { describeCatalogs, type ModelRow } from "./models.ts";
import { type Catalogs, fetchCatalogs, isKeyRejection } from "./request.ts";
import { deleteSnapshot, readSnapshot, writeSnapshot } from "./snapshot.ts";

export type RefreshResult = { models: number } | { error: unknown };

interface Prepared {
  id: string;
  catalogs: Catalogs;
  report(result: RefreshResult): void;
}

const state = processState("refresh", () => ({
  /** By connection and mode. A second refresh joins the first. */
  running: new Map<string, Promise<ModelRow[]>>(),
  prepared: undefined as Prepared | undefined,
  /** What this process published last. */
  published: undefined as { digest: string; fetchedAt: string; models: ModelRow[] } | undefined,
}));

const refreshId = ({ digest, mode }: Connection) => `${digest}/${mode}`;

/**
 * Hand over catalogs that were just fetched to verify a connection. OMP starts a refresh after every
 * sign-in, and that one uses them in place of another request. It reports its result once.
 */
export function prepareRefresh(
  connection: Connection,
  catalogs: Catalogs,
  report: (result: RefreshResult) => void,
): void {
  state.prepared = { id: refreshId(connection), catalogs, report };
}

/**
 * OMP's discovery callback. No key means no models and no request. Every failure throws, because OMP takes
 * an empty list for a successful answer and would drop the models it knows.
 */
export async function discoverModels(key: string | undefined): Promise<ModelRow[]> {
  if (!key) return [];
  const connection = requireConnection(key);
  const id = refreshId(connection);
  let running = state.running.get(id);
  if (!running) {
    running = refresh(connection, key).finally(() => state.running.delete(id));
    state.running.set(id, running);
  }
  return running;
}

async function refresh(connection: Connection, key: string): Promise<ModelRow[]> {
  const prepared = state.prepared?.id === refreshId(connection) ? state.prepared : undefined;
  if (prepared) state.prepared = undefined;
  try {
    const catalogs = prepared?.catalogs ?? (await fetchCatalogs(connection, key, sameConnection(connection)));
    const models = await publish(connection, catalogs);
    prepared?.report({ models: models.length });
    return models;
  } catch (error) {
    // Other failures keep the last snapshot in use. A rejected key must not live on through it.
    if (isKeyRejection(error)) await whileCurrent(connection, deleteSnapshot);
    prepared?.report({ error });
    throw error;
  }
}

async function publish(connection: Connection, catalogs: Catalogs): Promise<ModelRow[]> {
  const { digest, mode } = connection;
  const { fetchedAt } = catalogs;
  const { models, rows } = describeCatalogs(catalogs);
  const written = await whileCurrent(connection, async () => {
    await writeSnapshot({ digest, mode, fetchedAt, rows });
    state.published = { digest, fetchedAt, models };
  });
  if (written) return models;

  // Another change won. OMP still puts what is returned here into its list, so it must fit the new state.
  const { binding } = readConfig();
  const snapshot = binding && readSnapshot(binding.digest);
  const { published } = state;
  if (snapshot && snapshot.digest === published?.digest && snapshot.fetchedAt === published.fetchedAt) {
    return published.models;
  }
  throw new Refusal(catalogText.superseded);
}

/** Run `action` under the lock, but only if neither the connection nor the mode has changed. */
function whileCurrent({ digest, mode }: Connection, action: () => Promise<void>): Promise<boolean> {
  return withProfileLock(async () => {
    const config = readConfig();
    if (config.binding?.digest !== digest || routingMode(config) !== mode) return false;
    await action();
    return true;
  });
}
